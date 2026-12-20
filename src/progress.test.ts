import { assert, test } from 'orca/testing'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { externalProgress, parseBuildOutput } from './progress.ts'

test('distinguishes a lock wait from an active compile', () => {
  const wait = 'Build.bat is already running, waiting for existing script to terminate...\r\n'
  assert.deepEqual(parseBuildOutput(wait), { message: 'Waiting for Unreal’s build lock' })
  assert.deepEqual(parseBuildOutput(wait + 'Running UnrealBuildTool: dotnet\r\n'), {
    message: 'Starting UnrealBuildTool'
  })
})

test('reports the last complete compile or link action', () => {
  assert.deepEqual(parseBuildOutput(
    '[1/16] Compile [x64] Module.ConsciousnessCore.10.cpp\r\n' +
    '[2/16] Link [x64] UnrealEditor-ConsciousnessCore.lib\r\n' +
    '[3/16] Li'
  ), { completed: 2, total: 16, message: 'Link [x64] UnrealEditor-ConsciousnessCore.lib' })
})



test('attributes the shared log only to the matching workspace and running build', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'orca-ue-progress-'))
  try {
    const log = join(scratch, 'Log.txt')
    const workspace = 'D:/Worktrees/Quest-Workspace'
    const project = workspace + '/FracturedConsciousness.uproject'
    const started = '2026-12-20T16:27:20Z'
    writeFileSync(log, 'Log started at 12/20/2026 11:27:20 (' + started + ')\n' +
      'Resolved project argument ' + project + ' to ' + project + '\n' +
      '[6/16] Compile [x64] Module.FracturedConsciousness.2.cpp\n')
    assert.equal(externalProgress(log, workspace, Date.parse(started))?.completed, 6)
    assert.equal(externalProgress(log, 'D:\\Worktrees\\Other', Date.parse(started)), undefined)
    assert.equal(externalProgress(log, workspace, Date.parse(started) + 120000), undefined)
  } finally { rmSync(scratch, { recursive: true, force: true }) }
})
