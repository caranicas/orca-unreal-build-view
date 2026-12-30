import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import * as main from './worker.ts'
import { launch, workspaceFromCommand } from './windows.ts'
import type { Job } from './protocol.ts'

test('reorders persisted waiting jobs without touching a running job', async () => {
  const job = (id: string, state: Job['state']): Job =>
    ({ id, state, project: 'C:/' + id, tests: false, done: 0, queuedAt: 1 })
  const host = mockHost({ storage: { queue: { paused: true,
    jobs: [job('running', 'running'), job('first', 'queued'), job('last', 'queued')] } } })
  const worker = await mountWorker(main, { host })
  try {
    await worker.request('build.reorder', { id: 'last', before: 'first' })
    const storage = host.data().storage as { queue: { jobs: Job[] } }
    assert.deepEqual(storage.queue.jobs.map(job => job.id), ['running', 'last', 'first'])
    await worker.request('build.reorder', { id: 'last', before: null })
    const changed = host.data().storage as { queue: { jobs: Job[] } }
    assert.deepEqual(changed.queue.jobs.map(job => job.id), ['running', 'first', 'last'])
  } finally { await worker.deactivate() }
})

test('dispatch skips an unavailable association and uses the selected descriptor for both stages', async () => {
  const parent = realpathSync(tmpdir())
  const home = mkdtempSync(join(parent, 'orca-ue-dispatch-'))
  const worker = await mountWorker(main)
  const saved = new Map(['LOCALAPPDATA', 'ProgramFiles', 'ProgramData'].map(name => [name, process.env[name]]))
  try {
    for (const name of saved.keys()) process.env[name] = home
    const root = (minor: number) => join(home, 'Epic Games', 'UE_5.' + minor)
    for (const minor of [8, 9]) {
      for (const file of ['Build/BatchFiles/Build.bat', 'Binaries/DotNET/UnrealBuildTool/UnrealBuildTool.dll',
        'Binaries/Win64/UnrealEditor-Cmd.exe', 'Build/Build.version']) {
        const path = join(root(minor), 'Engine', file)
        mkdirSync(dirname(path), { recursive: true })
        writeFileSync(path, JSON.stringify({ MajorVersion: 5, MinorVersion: minor }))
      }
    }
    const missing = join(home, 'Missing.uproject')
    const project = join(home, 'Chosen.uproject')
    const setup = { source: root(9), managedRoot: join(home, 'Copies') }
    await assert.rejects(worker.request('build.setup', { ...setup, registerSecondary: root(8) }), /secondary copy/)
    const configured = await worker.request('build.setup', setup)
    assert.equal(configured.suggested, join(setup.managedRoot, 'UE_5.9-01'))
    assert.deepEqual(configured.engines.map(e => e.root), [root(8), root(9)])
    writeFileSync(missing, '{"EngineAssociation":"5.10"}')
    writeFileSync(project, '{"EngineAssociation":"5.8"}')
    mkdirSync(join(home, 'Tools'))
    for (const stage of ['Build', 'Test']) {
      writeFileSync(join(home, 'Tools', stage + '.ps1'),
        'param($UnrealRoot, $Port, $ReportDirectory)\n[IO.File]::WriteAllText((Join-Path $PSScriptRoot "' + stage + '.txt"), $UnrealRoot)')
    }
    const paused = await worker.request('build.enqueue', { project: missing, tests: false })
    assert.match(paused.jobs[0].detail ?? '', /5\.10/)
    await worker.request('build.enqueue', { project, tests: true, useProjectScripts: true })
    writeFileSync(project, '\uFEFF{"EngineAssociation":"5.9"}')
    const started = await worker.request('build.pause', { paused: false })
    assert.equal(started.jobs.find(job => job.plan?.projectFile === missing)?.state, 'queued')
    const running = started.jobs.find(job => job.state === 'running')
    assert.equal(running?.root, root(9), started.monitorError)
    const status = join(dirname(running!.output!), 'status.json')
    for (let i = 0; i < 100; i++) {
      if (existsSync(status) && JSON.parse(readFileSync(status, 'utf8').replace(/^\uFEFF/, '')).state !== 'running') break
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    const result = await worker.request('build.pause', { paused: true })
    assert.equal(result.jobs.find(job => job.id === running!.id)?.state, 'passed')
    for (const stage of ['Build', 'Test']) assert.equal(readFileSync(join(home, 'Tools', stage + '.txt'), 'utf8'), root(9))
  } finally {
    await worker.deactivate()
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    if (dirname(realpathSync(home)) === parent) rmSync(home, { recursive: true, force: true })
  }
})

test('runs the two requested stages and records the final result', async () => {
  const home = mkdtempSync(join(tmpdir(), 'orca-unreal-runner-'))
  try {
    mkdirSync(join(home, 'Tools'))
    writeFileSync(join(home, 'Tools', 'Build.ps1'), 'param($UnrealRoot)\nWrite-Output "fixture build"')
    writeFileSync(join(home, 'Tools', 'Test.ps1'), 'param($UnrealRoot, $Port, $ReportDirectory)\nWrite-Output "fixture tests"')
    const child = launch({ id: 'job', project: home, root: home, tests: true,
      state: 'running', done: 0, queuedAt: 1 }, home, 8100)
    const code = await new Promise((resolve, reject) => {
      child.once('exit', resolve)
      child.once('error', reject)
    })
    assert.equal(code, 0, readFileSync(join(home, 'runner.log'), 'utf8').replace(/\x00/g, ''))
    assert.ok(existsSync(join(home, 'status.json')), readFileSync(join(home, 'runner.log')).toString())
    const status = JSON.parse(readFileSync(join(home, 'status.json'), 'utf8').replace(/^\uFEFF/, ''))
    assert.equal(code, 0)
    assert.deepEqual([status.state, status.done], ['passed', 2])
  } finally { rmSync(home, { recursive: true, force: true }) }
})




test('identifies external workspaces from Unreal project arguments', () => {
  const project = 'D:/Some Worktree/Example.uproject'
  assert.equal(workspaceFromCommand('dotnet UBT.dll "-Project=' + project + '" -WaitMutex'),
    'D:/Some Worktree')
  assert.equal(workspaceFromCommand('UnrealEditor-Cmd.exe "' + project + '" -NullRHI'),
    'D:/Some Worktree')
  assert.equal(workspaceFromCommand('dotnet UBT.dll -Help'), undefined)
})

test('Start now accepts a waiting job without saving an override', async () => {
  const host = mockHost({ storage: { queue: { paused: true,
    jobs: [{ id: 'held', state: 'queued', project: 'D:/Held', tests: false, done: 0, queuedAt: 1 }] } } })
  const worker = await mountWorker(main, { host })
  try {
    await worker.request('build.start', { id: 'held' })
    const storage = host.data().storage as { queue: { jobs: Job[] } }
    assert.equal('force' in storage.queue.jobs[0], false)
    await assert.rejects(worker.request('build.start', { id: 'missing' }), /no longer waiting/)
  } finally { await worker.deactivate() }
})
