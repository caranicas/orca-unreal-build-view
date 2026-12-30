import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, extname, isAbsolute, join } from 'node:path'
import type { Engine, EnqueueInput, LaunchPlan } from './protocol.ts'

const isFile = (path: string) => !!statSync(path,{throwIfNoEntry:false})?.isFile()

export function projectAssociation(project: string, file = singleProjectFile(project)): string {
  let descriptor
  try { descriptor = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) }
  catch { throw new Error('Cannot read the Unreal project descriptor.') }
  if (!descriptor || typeof descriptor !== 'object' || Array.isArray(descriptor) ||
      (descriptor.EngineAssociation !== undefined && typeof descriptor.EngineAssociation !== 'string')) {
    throw new Error('Invalid Unreal project descriptor or EngineAssociation.')
  }
  return descriptor.EngineAssociation?.trim() ?? ''
}

export function matchesEngine(engine: Engine, association: string): boolean {
  if (!association) return true
  const release = association.replace(/^UE_/i, '')
  if (/^\d+\.\d+(?:\.\d+)?$/.test(release)) {
    return engine.version === release || !!engine.version?.startsWith(release + '.')
  }
  return engine.identifiers.some(id => id.toLowerCase() === association.toLowerCase())
}

export function resolveProject(input: EnqueueInput): { project: string; plan: LaunchPlan; kind: 'clean' | 'incremental' } {
  if (typeof input.project!=='string' || !isAbsolute(input.project) || typeof input.tests!=='boolean') {
    throw new Error('Enter an absolute path to an Unreal project folder or .uproject file.')
  }
  const path = realpathSync(input.project)
  const project = statSync(path).isDirectory() ? path : dirname(path)
  const projectFile = path === project ? singleProjectFile(project) : path
  if (extname(projectFile).toLowerCase()!=='.uproject' || !isFile(projectFile)) {
    throw new Error('Choose an Unreal .uproject file.')
  }
  projectAssociation(project, projectFile)
  const scripts = input.useProjectScripts === true
  if (scripts) {
    if (!isFile(join(project,'Tools/Build.ps1')) || (input.tests && !isFile(join(project,'Tools/Test.ps1')))) {
      throw new Error('Project scripts require Tools/Build.ps1 and, for test jobs, Tools/Test.ps1.')
    }
  }
  const target = typeof input.target==='string' ? input.target.trim() : ''
  if(target && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(target)) {
    throw new Error('Enter an Unreal Editor target name, for example ExampleEditor.')
  }
  const testFilter = typeof input.testFilter==='string' ? input.testFilter.trim() : ''
  if (input.tests && !scripts && !/^[A-Za-z0-9_.:/+ -]{1,200}$/.test(testFilter)) {
    throw new Error('Enter an automation test name, prefix, or Group:Name.')
  }
  const editorTarget = scripts ? '' : target || discoverEditorTarget(project,projectFile)
  const incremental = existsSync(join(project,'Binaries','Win64','UnrealEditor.modules'))
  return {
    project,
    plan: {
      projectFile, editorTarget, useProjectScripts:scripts,
      ...(input.tests && !scripts ? { testFilter } : {})
    },
    kind: incremental ? 'incremental' : 'clean'
  }
}

function singleProjectFile(folder: string): string {
  const files = readdirSync(folder,{withFileTypes:true}).filter(entry =>
    entry.isFile() && extname(entry.name).toLowerCase()==='.uproject'
  )
  if (files.length!==1) {
    throw new Error(files.length ? 'This folder contains multiple Unreal projects. Enter the .uproject path.'
      : 'No .uproject was found here. Enter the project folder or .uproject path.')
  }
  return join(folder,files[0].name)
}

function discoverEditorTarget(project: string, file: string): string {
  const source = join(project,'Source')
  const conventional = basename(file,extname(file))+'Editor'
  if (!existsSync(source)) return 'UnrealEditor'
  const targets = readdirSync(source,{withFileTypes:true})
    .filter(item=>item.isFile() && /\.Target\.cs$/i.test(item.name))
  const editors = targets.filter(item =>
    /\bTargetType\s*\.\s*Editor\b/.test(
      readFileSync(join(source,item.name),'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g,'')
    )
  ).map(item=>item.name.replace(/\.Target\.cs$/i,''))
  if (editors.length===1) return editors[0]
  if (editors.includes(conventional)) return conventional
  if (editors.length>1) throw new Error('Several Editor targets were found. Choose one under Advanced build options.')
  // A project with no native target can use the prebuilt editor.
  if (targets.length===0 && !/\"Modules\"\s*:\s*\[\s*{/.test(readFileSync(file,'utf8'))) return 'UnrealEditor'
  throw new Error('No Editor target was found. Enter the target name under Advanced build options.')
}
