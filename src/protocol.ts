export type BuildProgress = { message: string; completed?: number; total?: number }
export type SortMode = 'manual' | 'shortest' | 'longest'
export type Setup = { source: string; managedRoot: string }
export type Volume = { drive: string; free: number; total: number }
export type ManagedEngine = { id: string; root: string; state: 'copying' | 'ready' | 'removing' | 'failed'; detail?: string; identifiers?: string[] }
export type EnqueueInput = {
  project: string
  tests: boolean
  target?: string
  testFilter?: string
  useProjectScripts?: boolean
}
export type LaunchPlan = {
  projectFile: string
  editorTarget: string
  useProjectScripts: boolean
  testFilter?: string
}
export type Job = {
  id: string
  project: string
  tests: boolean
  plan?: LaunchPlan
  state: 'queued' | 'running' | 'passed' | 'failed'
  kind?: 'clean' | 'incremental'
  estimate?: {low:number; high:number; minutes:number; samples:number}
  queuedAt: number
  startedAt?: number
  finishedAt?: number
  root?: string
  pid?: number
  done: number
  progress?: BuildProgress
  detail?: string
  output?: string
  /** Snapshot only: the saturated drive holding this job. */
  hold?: { drive: string }
}
export type Engine = {
  root: string
  version?: string
  identifiers: string[]
  ready: boolean
  canBuild: boolean
  managed?: ManagedEngine
  canRegister?: boolean
  activity: { label: string; since: number; project?: string; progress?: BuildProgress }[]
}
export type Snapshot = {
  engines: Engine[]
  jobs: Job[]
  paused: boolean
  sort: SortMode
  setup?: Setup
  suggested?: string
  monitorError?: string
}

declare module 'orca' {
  interface PluginRequests {
    'build.view': { output: Snapshot }
    'build.enqueue': { input: EnqueueInput; output: Snapshot }
    'build.reorder': { input: { id: string; before: string | null }; output: Snapshot }
    'build.start': { input: { id: string }; output: Snapshot }
    'build.move': { input: { id: string; move: 'remove' }; output: Snapshot }
    'build.sort': { input: { mode: SortMode }; output: Snapshot }
    'build.pause': { input: { paused: boolean }; output: Snapshot }
    'build.setup': { input: Setup & { registerSecondary?: string }; output: Snapshot }
    'build.volumes': { output: Volume[] }
    'build.preview': { input: { root: string }; output: { root:string; drive:string; free:number; total:number; estimated:number } }
    'build.install': { input: { root: string }; output: Snapshot }
    'build.uninstall': { input: { id: string }; output: Snapshot }
  }
}
