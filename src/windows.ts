import { execFile, spawn } from 'node:child_process'
import { closeSync, existsSync, openSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import type { DiskCounter } from './drives.ts'
import { externalProgress } from './progress.ts'
import type { Engine, Job } from './protocol.ts'

const powershell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
const args = (script: string) => [
  '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')
]
const psString = (value: string) => "'" + value.replaceAll("'", "''") + "'"
export const key = (path: string) => path.replaceAll('/', '\\').replace(/\\+$/, '').toLowerCase()

function folders(parent: string, pattern: RegExp): string[] {
  try {
    return readdirSync(parent, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && pattern.test(entry.name))
      .map(entry => join(parent, entry.name))
  } catch { return [] }
}

export function secondaryRoots(local = process.env.LOCALAPPDATA): string[] {
  return local ? folders(join(local, 'Unreal Engine'), /^UE_\d+\.\d+-Secondary$/i) : []
}

function optionalFile(path: string): string {
  try { return readFileSync(path, 'utf8').replace(/^\uFEFF/, '') }
  catch { return '' }
}

function parseJson(text: string) {
  try { return JSON.parse(text) }
  catch { return undefined }
}

export type CustomEngine = { root: string; identifiers: string[] }
export function customEngines(local = process.env.LOCALAPPDATA): CustomEngine[] {
  if (!local) return []
  const items = parseJson(optionalFile(join(local, 'com.epicgames.eglv2', 'ue', 'custom-engines.json')))
  if (!Array.isArray(items)) return []
  return items.flatMap(item => {
    const root = typeof item === 'string' ? item :
      item?.dir ?? item?.path ?? item?.root ?? item?.enginePath ?? item?.engineRoot ?? item?.installLocation
    if (typeof root !== 'string' || !isAbsolute(root)) return []
    const identifiers = [item.id, item.identifier, item.name, item.engineId, item.installationId].filter(id => typeof id === 'string' && id)
    return [{ root, identifiers }]
  })
}

export function installRoots(env = process.env, custom = customEngines(env.LOCALAPPDATA), source?: string): string[] {
  const roots = new Map<string, string>()
  const add = (root: unknown) => {
    if (typeof root === 'string' && isAbsolute(root) && !roots.has(key(root))) roots.set(key(root), root)
  }
  // Resolve updates before filtering. A cancellation or move must also supersede an older complete record.
  const latest = new Map<string, string>()
  const recorded = new Set<string>()
  if (env.LOCALAPPDATA) {
    const log = optionalFile(join(env.LOCALAPPDATA, 'com.epicgames.eglv2', 'installations.jsonl'))
    for (const line of log.split(/\r?\n/)) {
      if (!line.trim()) continue
      const item = parseJson(line)
      if (typeof item?.installationId !== 'string' || !item.installationId) continue
      latest.delete(item.installationId)
      if (item.namespace !== 'ue' || typeof item.artifactId !== 'string' || !item.artifactId.startsWith('UE_') ||
          typeof item.dir !== 'string') continue
      recorded.add(key(item.dir))
      if (item.complete === true) latest.set(item.installationId, item.dir)
    }
  }
  for (const root of latest.values()) add(root)
  for (const item of custom) add(item.root)

  const fallback = (root: string) => { if (typeof root === 'string' && !recorded.has(key(root))) add(root) }
  const manifest = join(env.ProgramData ?? 'C:\\ProgramData', 'Epic', 'UnrealEngineLauncher', 'LauncherInstalled.dat')
  const legacy = parseJson(optionalFile(manifest))?.InstallationList
  if (Array.isArray(legacy)) {
    for (const item of legacy) if (/^UE_/.test(item?.AppName)) fallback(item.InstallLocation)
  }
  folders(join(env.ProgramFiles ?? 'C:\\Program Files', 'Epic Games'), /^UE_/i).forEach(fallback)
  secondaryRoots(env.LOCALAPPDATA).forEach(fallback)
  if (source) fallback(source)
  return [...roots.values()]
}

export type Process = {
  ProcessId: number
  ParentProcessId: number
  Name: string
  CommandLine?: string
  ExecutablePath?: string
  Since: number
}

export type HostSample = { processes: Process[]; disks: DiskCounter[]; registrations: CustomEngine[] }

/** One PowerShell call per tick reads Unreal processes and raw PhysicalDisk idle counters. */
export function sample(disks = true): Promise<HostSample> {
  const script = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$rows = Get-CimInstance Win32_Process -Filter "Name = 'dotnet.exe' OR Name = 'cmd.exe' OR Name = 'powershell.exe' OR Name = 'pwsh.exe' OR Name LIKE 'UnrealEditor%.exe' OR Name = 'UnrealBuildTool.exe' OR Name = 'AutomationTool.exe'" |
    Select-Object ProcessId, ParentProcessId, Name, CommandLine, ExecutablePath, @{n='Since';e={([datetimeoffset]$_.CreationDate).ToUnixTimeMilliseconds()}}
$disks = @()
if ($${disks ? 'true' : 'false'}) { try {
    # A short timeout keeps a slow counter provider from stalling process monitoring.
    $disks = @(Get-CimInstance Win32_PerfRawData_PerfDisk_PhysicalDisk -OperationTimeoutSec 2 |
        Select-Object @{n='name';e={$_.Name}}, @{n='idle';e={[double]$_.PercentIdleTime}}, @{n='stamp';e={[double]$_.Timestamp_Sys100NS}})
} catch {
    # Without disk counters the queue starts jobs as before.
} }
# A custom engine may have only a path in the launcher and a project identifier in the registry.
$registrations = @()
try {
    $builds = Get-Item -LiteralPath 'HKCU:\\Software\\Epic Games\\Unreal Engine\\Builds'
    $registrations = @(foreach ($id in $builds.GetValueNames()) {
        $root = $builds.GetValue($id)
        if ($id -and $root -is [string]) { @{root=$root; identifiers=@($id)} }
    })
} catch { }
ConvertTo-Json -InputObject @{ processes = @($rows); disks = $disks; registrations = $registrations } -Compress -Depth 4
`
  return new Promise((resolve, reject) => {
    execFile(powershell, args(script), { windowsHide: true, timeout: 7500 }, (error, stdout) => {
      if (error) return reject(new Error('Windows process monitoring is unavailable. Dispatch is paused.'))
      try {
        const parsed = JSON.parse(stdout.replace(/^\uFEFF/, '').trim())
        resolve({ processes: parsed.processes ?? [], disks: parsed.disks ?? [], registrations: parsed.registrations ?? [] })
      } catch { reject(new Error('Windows returned an unreadable process snapshot. Dispatch is paused.')) }
    })
  })
}

export const processes = async (): Promise<Process[]> => (await sample(false)).processes

export function engineVersion(root: string): string | undefined {
  const version = parseJson(optionalFile(join(root, 'Engine/Build/Build.version')))
  if (!Number.isSafeInteger(version?.MajorVersion) || version.MajorVersion <= 0 ||
      !Number.isSafeInteger(version.MinorVersion) || version.MinorVersion < 0) return undefined
  const release = version.MajorVersion + '.' + version.MinorVersion
  return Number.isSafeInteger(version.PatchVersion) && version.PatchVersion >= 0 ? release + '.' + version.PatchVersion : release
}

export const canBuild = (root: string) => !!engineVersion(root)

export const endpointsReady = (root: string) => [
  'Engine/Build/BatchFiles/Build.bat',
  'Engine/Binaries/DotNET/UnrealBuildTool/UnrealBuildTool.dll',
  'Engine/Binaries/Win64/UnrealEditor-Cmd.exe'
].every(path => existsSync(join(root, path)))

function isUnrealProcess(row: Process): boolean {
  return /UnrealEditor|UnrealBuildTool|AutomationTool|RunUAT|Build\.bat/i.test(
    row.Name + ' ' + (row.CommandLine ?? '')
  )
}

export function workspaceFromCommand(command: string): string | undefined {
  const project = /(?:^|\s)["']?-Project=(?:"([^"]+\.uproject)"|'([^']+\.uproject)'|([^"'\r\n]+?\.uproject))(?=$|[\s"'])/i.exec(command)
  const positional = /(?:^|\s)(?:"([a-z]:[\\/][^"]+\.uproject)"|'([a-z]:[\\/][^']+\.uproject)'|([a-z]:[\\/][^\s"']+\.uproject))(?=$|\s)/i.exec(command)
  const path = (project ?? positional)?.slice(1).find(Boolean)
  return path && /^[a-z]:[\\/]/i.test(path) ? dirname(path) : undefined
}
export function engines(roots: string[], rows: Process[], custom = customEngines()): Engine[] {
  return roots.map(root => {
    const byPid = new Map(rows.map(row => [row.ProcessId, row]))
    const prefix = key(root) + '\\'
    const matching = rows.filter(row => {
      if (!isUnrealProcess(row)) return false
      let current: Process | undefined = row
      const seen = new Set<number>()
      while (current && !seen.has(current.ProcessId)) {
        seen.add(current.ProcessId)
        if (key(current.ExecutablePath ?? '').startsWith(prefix) ||
            key(current.CommandLine ?? '').includes(prefix + 'engine\\')) return true
        current = byPid.get(current.ParentProcessId)
      }
      return false
    })
    const buildTools = matching.filter(row => /UnrealBuildTool/i.test(row.CommandLine ?? row.Name))
    const activity = matching.filter(row => !(row.Name.toLowerCase() === 'cmd.exe' &&
      buildTools.some(tool => tool.ParentProcessId === row.ProcessId))).map(row => {
      const command = row.CommandLine ?? row.Name
      const project = workspaceFromCommand(command)
      const isBuildTool = buildTools.includes(row)
      // The default UBT log is shared by the account. Only use it for a matching live process.
      const progress = isBuildTool && project && process.env.LOCALAPPDATA && !/\s["']?-Log=/i.test(command)
        ? externalProgress(join(process.env.LOCALAPPDATA, 'UnrealBuildTool', 'Log.txt'), project, row.Since)
        : undefined
      const label = /AutomationTool|RunUAT/i.test(command) ? 'Automation Tool' :
        /UnrealEditor/i.test(row.Name) ? (/Automation RunTests/i.test(command) ? 'Automation tests' : 'Editor open') :
          isBuildTool ? 'UnrealBuildTool' : 'Build.bat'
      return {
        label, since: row.Since,
        ...(project ? { project } : {}),
        ...(progress ? { progress } : {})
      }
    })
    const version = engineVersion(root)
    const identifiers = custom.filter(entry => key(entry.root) === key(root)).flatMap(entry => entry.identifiers)
    return { root, ready: endpointsReady(root), canBuild: !!version, version, identifiers, activity }
  })
}

function stageCommands(job: Job, home: string, port: number) {
  const plan = job.plan
  const report = psString(join(home,'report'))
  if (!plan || plan.useProjectScripts) {
    return {
      build: [
        '$global:LASTEXITCODE = 0',
        "& (Join-Path $project 'Tools/Build.ps1') -UnrealRoot $engine *>> $buildLog",
        'if ($LASTEXITCODE -ne 0) { throw "Project build script exited with code $LASTEXITCODE." }'
      ].join('\n'),
      test: [
        '$global:LASTEXITCODE = 0',
        "& (Join-Path $project 'Tools/Test.ps1') -UnrealRoot $engine -Port "+port+" -ReportDirectory "+report+" *>> $buildLog",
        'if ($LASTEXITCODE -ne 0) { throw "Project test script exited with code $LASTEXITCODE." }'
      ].join('\n')
    }
  }
  const build = [
    "$build = Join-Path $engine 'Engine/Build/BatchFiles/Build.bat'",
    "$projectArg = "+psString('-Project='+plan.projectFile),
    "$ubtLog = "+psString('-Log='+join(home,'ubt.log')),
    "& $build "+psString(plan.editorTarget)+" Win64 Development $projectArg -WaitMutex -NoHotReloadFromIDE $ubtLog *>> $buildLog",
    'if ($LASTEXITCODE -ne 0) { throw "UnrealBuildTool exited with code $LASTEXITCODE." }'
  ].join('\n')
  const test = [
    "$editor = Join-Path $engine 'Engine/Binaries/Win64/UnrealEditor-Cmd.exe'",
    '$uproject = '+psString(plan.projectFile),
    '$automation = '+psString('-ExecCmds=Automation RunTests '+(plan.testFilter ?? '')),
    '$report = '+report,
    '$testLog = '+psString('-abslog='+join(home,'automation.log')),
    '$profile = '+psString('-UserDir='+join(home,'Profile')),
    'New-Item -ItemType Directory -Path $report | Out-Null',
    '& $editor $uproject -unattended -nop4 -nosplash $automation "-TestExit=Automation Test Queue Empty" "-ReportExportPath=$report" $testLog $profile *>> $buildLog',
    'if ($LASTEXITCODE -ne 0) { throw "Unreal automation exited with code $LASTEXITCODE." }',
    "$reportFile = Join-Path $report 'index.json'",
    'if (!(Test-Path -LiteralPath $reportFile -PathType Leaf)) { throw "Unreal did not write an automation report." }',
    '$summary = Get-Content -LiteralPath $reportFile -Raw | ConvertFrom-Json',
    '$counts = @("succeeded", "succeededWithWarnings", "failed", "notRun", "inProcess")',
    'if (@($counts | Where-Object { $null -eq $summary.$_ -or $summary.$_ -isnot [int] -or $summary.$_ -lt 0 }).Count -gt 0) { throw "Unreal wrote an invalid automation report." }',
    '$passed = $summary.succeeded + $summary.succeededWithWarnings',
    'if ($summary.failed -or $summary.notRun -or $summary.inProcess -or !$passed) { throw "Automation incomplete: $passed passed, $($summary.failed) failed, $($summary.notRun) not run, $($summary.inProcess) in progress." }',
    '$detail = "$passed automation tests passed ($($summary.succeededWithWarnings) with warnings)"'
  ].join('\n')
  return {build,test}
}

export function launch(job: Job, home: string, port: number) {
  const output = join(home, 'build.log')
  const status = join(home, 'status.json')
  const commands = stageCommands(job, home, port)
  const script = `
$ErrorActionPreference = 'Stop'
$project = ${psString(job.project)}
$engine = ${psString(job.root!)}
$buildLog = ${psString(output)}
$statusPath = ${psString(status)}
$done = 0
$detail = 'Completed'
function Set-Result([string]$state, [string]$detail) {
    @{state=$state;done=$done;detail=$detail;updatedAt=[DateTimeOffset]::Now.ToUnixTimeMilliseconds()} |
        ConvertTo-Json -Compress | Set-Content -LiteralPath "$statusPath.new" -Encoding UTF8
    if ([IO.File]::Exists($statusPath)) { [IO.File]::Replace("$statusPath.new", $statusPath, [NullString]::Value) }
    else { [IO.File]::Move("$statusPath.new", $statusPath) }
}
try {
    Set-Location -LiteralPath $project
    Set-Result 'running' 'Building Editor'
    ${commands.build}
    $done = 1
    ${job.tests ? `
    Set-Result 'running' 'Running automation'
    ${commands.test}
    $done = 2
    ` : ''}
    Set-Result 'passed' $detail
} catch {
    $_ | Out-String | Add-Content -LiteralPath $buildLog
    Set-Result 'failed' $_.Exception.Message
    exit 1
}`
  const bootstrap = openSync(join(home, 'runner.log'), 'a')
  try {
    return spawn(powershell, args(script), {
      windowsHide: true, stdio: ['ignore', bootstrap, bootstrap]
    })
  } finally { closeSync(bootstrap) }
}
