import { execFile, spawn } from 'node:child_process'
import { closeSync, existsSync, openSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { externalProgress } from './progress.ts'
import type { Engine, Job } from './protocol.ts'

const powershell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
const args = (script: string) => [
  '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')
]
const psString = (value: string) => "'" + value.replaceAll("'", "''") + "'"
export const key = (path: string) => path.replaceAll('/', '\\').replace(/\\+$/, '').toLowerCase()

export function secondaryRoot(): string {
  return join(process.env.LOCALAPPDATA ?? '', 'Unreal Engine', 'UE_5.8-Secondary')
}

export function installRoots(): string[] {
  const primary = join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Epic Games', 'UE_5.8')
  const secondary = secondaryRoot()
  const roots = new Map([[key(primary), primary]])
  if (existsSync(secondary)) roots.set(key(secondary), secondary)
  const manifest = join(process.env.ProgramData ?? 'C:\\ProgramData', 'Epic', 'UnrealEngineLauncher', 'LauncherInstalled.dat')
  try {
    for (const item of JSON.parse(readFileSync(manifest, 'utf8')).InstallationList) {
      if (/^UE_/.test(item.AppName) && typeof item.InstallLocation === 'string') {
        roots.set(key(item.InstallLocation), item.InstallLocation)
      }
    }
  } catch {
    // The known local roots are also usable without a Launcher manifest.
  }
  const epic = join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Epic Games')
  try {
    for (const folder of readdirSync(epic, { withFileTypes: true })) {
      if (folder.isDirectory() && /^UE_/.test(folder.name)) {
        const root = join(epic, folder.name)
        roots.set(key(root), root)
      }
    }
  } catch {
    // A Launcher install is optional.
  }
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

export function processes(): Promise<Process[]> {
  const script = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$rows = Get-CimInstance Win32_Process -Filter "Name = 'dotnet.exe' OR Name = 'cmd.exe' OR Name = 'powershell.exe' OR Name = 'pwsh.exe' OR Name LIKE 'UnrealEditor%.exe' OR Name = 'UnrealBuildTool.exe' OR Name = 'AutomationTool.exe'" |
    Select-Object ProcessId, ParentProcessId, Name, CommandLine, ExecutablePath, @{n='Since';e={([datetimeoffset]$_.CreationDate).ToUnixTimeMilliseconds()}}
ConvertTo-Json -InputObject @($rows) -Compress
`
  return new Promise((resolve, reject) => {
    execFile(powershell, args(script), { windowsHide: true, timeout: 7500 }, (error, stdout) => {
      if (error) return reject(new Error('Windows process monitoring is unavailable. Dispatch is paused.'))
      try { resolve(JSON.parse(stdout.replace(/^\uFEFF/, '').trim())) }
      catch { reject(new Error('Windows returned an unreadable process snapshot. Dispatch is paused.')) }
    })
  })
}

export function canBuild(root: string): boolean {
  try {
    const version = JSON.parse(readFileSync(join(root, 'Engine/Build/Build.version'), 'utf8').replace(/^\uFEFF/, ''))
    return version.MajorVersion === 5 && version.MinorVersion === 8
  } catch { return false }
}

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
export function engines(roots: string[], rows: Process[]): Engine[] {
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
    return { root, ready: endpointsReady(root), canBuild: canBuild(root), activity }
  })
}

export function launch(job: Job, home: string, port: number) {
  const output = join(home, 'build.log')
  const status = join(home, 'status.json')
  const script = `
$ErrorActionPreference = 'Stop'
$project = ${psString(job.project)}
$engine = ${psString(job.root!)}
$buildLog = ${psString(output)}
$statusPath = ${psString(status)}
$done = 0
function Set-Result([string]$state, [string]$detail) {
    @{state=$state;done=$done;detail=$detail;updatedAt=[DateTimeOffset]::Now.ToUnixTimeMilliseconds()} |
        ConvertTo-Json -Compress | Set-Content -LiteralPath "$statusPath.new" -Encoding UTF8
    if ([IO.File]::Exists($statusPath)) { [IO.File]::Replace("$statusPath.new", $statusPath, [NullString]::Value) }
    else { [IO.File]::Move("$statusPath.new", $statusPath) }
}
try {
    Set-Location -LiteralPath $project
    Set-Result 'running' 'Building Editor'
    & (Join-Path $project 'Tools/Build.ps1') -UnrealRoot $engine *>> $buildLog
    $done = 1
    ${job.tests ? `
    Set-Result 'running' 'Running automation'
    & (Join-Path $project 'Tools/Test.ps1') -UnrealRoot $engine -Port ${port} -ReportDirectory ${psString(join(home, 'report'))} *>> $buildLog
    $done = 2
    ` : ''}
    Set-Result 'passed' 'Completed'
} catch {
    $_ | Out-String | Add-Content -LiteralPath $buildLog
    Set-Result 'failed' $_.Exception.Message
}`
  const bootstrap = openSync(join(home, 'runner.log'), 'a')
  try {
    return spawn(powershell, args(script), {
      windowsHide: true, stdio: ['ignore', bootstrap, bootstrap]
    })
  } finally { closeSync(bootstrap) }
}
