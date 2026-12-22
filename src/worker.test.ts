import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
