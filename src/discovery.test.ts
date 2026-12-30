import { assert, test } from 'orca/testing'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { customEngines, engines, installRoots } from './windows.ts'
import { matchesEngine } from './projects.ts'

test('resolves launcher updates before filtering and keeps independent fallback installations', () => {
  const parent = realpathSync(tmpdir())
  const folder = mkdtempSync(join(parent, 'orca-ue-discovery-'))
  const env = { LOCALAPPDATA: folder, ProgramFiles: folder, ProgramData: folder }
  const write = (file: string, content: string) => {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, content)
  }
  try {
    const launcher = join(folder, 'com.epicgames.eglv2')
    const moved = join(folder, 'Epic Games', 'UE_5.9')
    const current = join(folder, 'User Games', 'UE_5.9')
    const canceled = join(folder, 'Epic Games', 'UE_5.7')
    const fallback = join(folder, 'Epic Games', 'UE_5.8')
    const secondary = join(folder, 'Unreal Engine', 'UE_5.9-Secondary')
    const legacy = join(folder, 'Old Games', 'UE_5.6')
    const custom = join(folder, 'Source build')
    for (const dir of [moved, canceled, fallback, secondary]) mkdirSync(dir, { recursive: true })
    assert.deepEqual(installRoots(env).sort(), [moved, canceled, fallback, secondary].sort())

    const record = { installationId: 'a', dir: moved, namespace: 'ue', artifactId: 'UE_5.9', complete: true }
    const entries = [
      record, { ...record, dir: current },
      { ...record, installationId: 'b', dir: canceled }, { installationId: 'b', complete: false },
      { ...record, installationId: 'c', dir: join(folder, 'Plugin'), artifactId: 'FabPlugin_5.9' },
      { ...record, installationId: 'd', dir: join(folder, 'Game'), namespace: 'game' },
      { ...record, installationId: 'e', dir: join(folder, 'Pending'), complete: 'true' },
      { ...record, installationId: 'f', dir: join(folder, 'Removed') },
      { ...record, installationId: 'f', namespace: 'game' }
    ]
    write(join(launcher, 'installations.jsonl'), '\uFEFF' + entries.map(row => JSON.stringify(row)).join('\r\n') + '\n{"incomplete"')
    write(join(folder, 'Epic', 'UnrealEngineLauncher', 'LauncherInstalled.dat'), JSON.stringify({
      InstallationList: [legacy, current.toUpperCase(), canceled].map(InstallLocation => ({ AppName: 'UE_5', InstallLocation }))
    }))
    const customFile = join(launcher, 'ue', 'custom-engines.json')
    write(customFile, 'invalid')
    assert.deepEqual(installRoots(env), [current, legacy, fallback, secondary])
    assert.deepEqual(installRoots(env, [], canceled), [current, legacy, fallback, secondary])
    write(customFile, JSON.stringify([null, 'relative', { path: custom, id: '{CUSTOM}' }, current, join(folder, 'Other')]))
    assert.deepEqual(installRoots(env), [current, custom, join(folder, 'Other'), legacy, fallback, secondary])
    write(join(custom, 'Engine/Build/Build.version'), '\uFEFF{"MajorVersion":6,"MinorVersion":0,"PatchVersion":2}')
    const [engine] = engines([custom], [], customEngines(folder))
    assert.ok(engine.canBuild)
    assert.ok(!engine.ready)
    for (const name of ['', '6.0', 'UE_6.0', '6.0.2', '{custom}']) assert.ok(matchesEngine(engine, name))
    for (const name of ['6.0.1', '6.01', '5.9', '{different}']) assert.ok(!matchesEngine(engine, name))
  } finally {
    if (dirname(realpathSync(folder)) === parent) rmSync(folder, { recursive: true, force: true })
  }
})
