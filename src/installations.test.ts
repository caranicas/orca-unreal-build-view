import { assert, test } from 'orca/testing'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { checkSetup, copyEngine, ownedEngine, previewDestination, removeEngine, suggestion } from './installations.ts'
import { engineVersion } from './windows.ts'
import { estimate, queuedJobs } from './schedule.ts'
import type { Job, ManagedEngine } from './protocol.ts'

test('copies a fixture to a distinct destination and removes only its owned engine', async () => {
  const parent = realpathSync(tmpdir())
  const scratch = mkdtempSync(join(parent,'orca-ue-install-'))
  try {
    const source = join(scratch,'source')
    for (const file of [
      'Engine/Build/BatchFiles/Build.bat',
      'Engine/Binaries/DotNET/UnrealBuildTool/UnrealBuildTool.dll',
      'Engine/Binaries/Win64/UnrealEditor-Cmd.exe',
      'Engine/Build/Build.version'
    ]) {
      const relative=join(source,file)
      mkdirSync(dirname(relative),{recursive:true})
      writeFileSync(relative,'{"MajorVersion":5,"MinorVersion":9,"PatchVersion":1}')
    }
    const setup = checkSetup({source, managedRoot:join(scratch,'new')})
    const install:ManagedEngine={id:'fixture',root:join(setup.managedRoot,'UE_5.9-01'),state:'copying'}
    assert.equal(suggestion(setup,[source]),install.root)
    assert.equal(suggestion(setup,[install.root]),join(setup.managedRoot,'UE_5.9-02'))
    assert.equal(previewDestination(setup,install.root,[source]).root,install.root)
    assert.throws(()=>previewDestination(setup,join(source,'embedded'),[source]))
    await assert.rejects(removeEngine({...install,root:source}))
    await copyEngine(source,install)
    assert.equal(engineVersion(install.root),'5.9.1')
    assert.ok(ownedEngine(install))
    assert.ok(existsSync(join(install.root,'Engine','Build','Build.version')))
    await removeEngine(install)
    assert.equal(existsSync(install.root),false)
    assert.ok(existsSync(source))
  } finally {
    if(dirname(realpathSync(scratch))===parent) rmSync(scratch,{recursive:true,force:true})
  }
})

test('sorts measured jobs in both directions and leaves unknown estimates last', () => {
  const job=(id:string,kind:Job['kind'],tests:boolean):Job=>({
    id,project:id,kind,tests,state:'queued',queuedAt:0,done:0
  })
  const quick=job('quick','incremental',false)
  const long=job('long','clean',true)
  const unknown=job('unknown','clean',false)
  const sample=(base:Job,index:number,minutes:number):Job=>({
    ...base,id:base.id+index,state:'passed',startedAt:1,finishedAt:1+minutes*60000
  })
  const records=[unknown,long,quick,...[2,3,5].map((x,i)=>sample(quick,i,x)),
    ...[24,26,29].map((x,i)=>sample(long,i,x))]
  assert.equal(estimate(unknown,records),undefined)
  assert.equal(estimate(quick,records)?.minutes,3)
  assert.deepEqual(queuedJobs(records,'shortest').map(x=>x.id),['quick','long','unknown'])
  assert.deepEqual(queuedJobs(records,'longest').map(x=>x.id),['long','quick','unknown'])
})
