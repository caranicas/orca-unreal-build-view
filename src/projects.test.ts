import { assert, test } from 'orca/testing'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { projectAssociation, resolveProject } from './projects.ts'

function workspace(testCase: (folder:string)=>void) {
  const parent=realpathSync(tmpdir())
  const folder=mkdtempSync(join(parent,'orca-ue-projects-'))
  try { testCase(folder) }
  finally { if (dirname(realpathSync(folder))===parent) rmSync(folder,{recursive:true,force:true}) }
}

test('accepts a native project in a folder with a different name or via an explicit descriptor', () => workspace(folder=>{
  const descriptor=join(folder,'Example.uproject')
  writeFileSync(descriptor,'{"FileVersion":3,"Modules":[{"Name":"Example"}]}')
  mkdirSync(join(folder,'Source'))
  writeFileSync(join(folder,'Source','CustomEditor.Target.cs'),'Type = TargetType.Editor;')
  assert.equal(resolveProject({project:folder,tests:false}).plan.editorTarget,'CustomEditor')
  assert.equal(resolveProject({project:descriptor,tests:true,testFilter:'Example.Smoke'}).plan.testFilter,'Example.Smoke')
  assert.throws(()=>resolveProject({project:folder,tests:true,testFilter:'Example;Quit'}))
  writeFileSync(join(folder,'Other.uproject'),'{}')
  assert.throws(()=>resolveProject({project:folder,tests:false}))
  assert.equal(resolveProject({project:descriptor,tests:false,target:'ReplacementEditor'}).plan.editorTarget,'ReplacementEditor')
}))

test('accepts content-only projects and keeps script adapters opt-in', () => workspace(folder=>{
  writeFileSync(join(folder,'Example.uproject'),'{"FileVersion":3}')
  assert.equal(resolveProject({project:folder,tests:false}).plan.editorTarget,'UnrealEditor')
  assert.throws(()=>resolveProject({project:folder,tests:false,useProjectScripts:true}))
  mkdirSync(join(folder,'Tools'))
  writeFileSync(join(folder,'Tools','Build.ps1'),'')
  assert.equal(resolveProject({project:folder,tests:false,useProjectScripts:true}).plan.useProjectScripts,true)
  assert.equal(resolveProject({project:folder,tests:false}).plan.useProjectScripts,false)
}))

test('reads the association of legacy queued projects and rejects unreadable descriptors', () => workspace(folder=>{
  const file = join(folder, 'Example.uproject')
  writeFileSync(file, '{"EngineAssociation":"5.8"}')
  assert.equal(projectAssociation(folder), '5.8')
  for (const contents of ['{}', '{"EngineAssociation":""}']) {
    writeFileSync(file, contents)
    assert.equal(projectAssociation(folder), '')
  }
  for (const contents of ['{', '{"EngineAssociation":5.9}']) {
    writeFileSync(file, contents)
    assert.throws(() => resolveProject({project:file, tests:false}), /descriptor/)
  }
}))
