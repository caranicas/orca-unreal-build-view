import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import type { Engine, Job, ManagedEngine, Setup, Snapshot, SortMode } from './protocol.ts'
import { buildProgress } from './progress.ts'
import { customEngines, engines, installRoots, key, launch, processes, sample, secondaryRoots, type CustomEngine, type Process } from './windows.ts'
import { DriveGate } from './drives.ts'

import { checkSetup, copyEngine, ownedEngine, previewDestination, registerExisting, removeEngine, suggestion, volumes } from './installations.ts'
import { estimate, queuedJobs } from './schedule.ts'
import { matchesEngine, projectAssociation, resolveProject } from './projects.ts'

type Queue = { paused: boolean; jobs: Job[]; sort?: SortMode }
type Registry = { setup?: Setup; managed: ManagedEngine[] }
let timer: ReturnType<typeof setInterval> | undefined

export default function activate(orca: OrcaWorkerApi): void {
  let queue: Queue = { paused: true, jobs: [] }
  let registry: Registry = { managed:[] }
  let ready = false
  let rows: Process[] = []
  let registrations: CustomEngine[] = []
  let installations: Engine[] = []
  const waiting = new Map<string, string>()
  let monitorError: string | undefined
  let lastScan = 0
  let pending: Promise<unknown> = Promise.resolve()
  const gate = new DriveGate()

  function serial<T>(action: () => Promise<T>): Promise<T> {
    const result = pending.then(async () => {
      if (!ready) {
        queue = (await orca.storage.get('queue')) as Queue ?? queue
        registry = (await orca.storage.get('installations')) as Registry ?? registry
        const interrupted = registry.managed.some(i=>i.state==='copying'||i.state==='removing')
        if (interrupted) {
          registry.managed = registry.managed.map(i=>i.state==='copying'||i.state==='removing'
            ? { ...i, state:ownedEngine(i) && i.state==='copying' ? 'ready' : 'failed',
                detail:'Orca restarted during this operation. Check the destination for partial files.' } : i)
          await orca.storage.set('installations', registry)
        }
        ready = true
      }
      return action()
    })
    pending = result.catch(() => {})
    return result
  }

  const save = () => orca.storage.set('queue', queue)
  async function remember(next: Registry) {
    await orca.storage.set('installations', next)
    registry = next
    scan()
  }
  const roots = (custom = customEngines()) => [...new Map([
    ...installRoots(process.env, custom, registry.setup?.source),
    ...registry.managed.map(engine=>engine.root)
  ].map(root=>[key(root),root])).values()]
  function scan() {
    const custom = customEngines()
    const secondary = new Set(secondaryRoots().map(key))
    installations = engines(roots(custom), rows, [...custom, ...registrations]).map(engine => {
      const managed = registry.managed.find(item=>key(item.root)===key(engine.root))
      if (managed) return {...engine, managed, identifiers: [...engine.identifiers, ...(managed.identifiers ?? [])]}
      return secondary.has(key(engine.root)) && engine.ready && engine.canBuild
        ? {...engine,canRegister:true} : engine
    })
  }
  function finishInstall(id: string, state: ManagedEngine['state'] | 'removed', detail?: string) {
    return serial(async () => {
      const managed = registry.managed.filter(engine=>state!=='removed'||engine.id!==id)
        .map(engine=>engine.id===id && state!=='removed' ? { ...engine, state, ...(detail ? {detail} : {}) } : engine)
      await remember({ ...registry, managed })
      lastScan = 0
    })
  }
  const snapshot = (): Snapshot => ({
    engines: installations,
    jobs: [...queue.jobs.filter(job=>job.state!=='queued'), ...queuedJobs(queue.jobs,queue.sort ?? 'manual')].map(job => {
      const progress = job.state === 'running' && job.done === 0 && job.output
        ? buildProgress(job.output) : undefined
      const duration = job.state==='queued' ? estimate(job,queue.jobs) : undefined
      const detail = job.state==='queued' ? waiting.get(job.id) : undefined
      const hold = job.state==='queued' && !detail ? gate.hold(job.id) : undefined
      return { ...job, ...(progress?{progress}:{}), ...(duration?{estimate:duration}:{}), ...(hold?{hold}:{}), ...(detail?{detail}:{}) }
    }), paused: queue.paused, sort:queue.sort ?? 'manual',
    ...(registry.setup ? { setup:registry.setup, suggested:suggestion(registry.setup,installations.map(e=>e.root)) } : {}),
    ...(monitorError ? { monitorError } : {})
  })

  async function tick() {
    if (Date.now() - lastScan < 3000) return
    lastScan = Date.now()
    try {
      const host = await sample()
      rows = host.processes
      registrations = host.registrations
      gate.record(host.disks, Date.now())
      monitorError = undefined
    } catch (error) {
      monitorError = (error as Error).message
    }
    scan()
    if (monitorError) return
    let changed = false
    const running = queue.jobs.filter(job => job.state === 'running')
    for (const job of running) {
      try {
        const status = JSON.parse(readFileSync(join(dirname(job.output!), 'status.json'), 'utf8').replace(/^\uFEFF/, ''))
        if (job.state !== status.state || job.done !== status.done || job.detail !== status.detail) {
          job.state = status.state
          job.done = status.done
          job.detail = String(status.detail).slice(0, 350)
          if (job.state !== 'running') job.finishedAt = status.updatedAt
          changed = true
        }
      } catch {
        // A runner has a short window between launch and its first status write.
      }
      if (job.state === 'running' && Date.now() - job.startedAt! > 12000 &&
          !rows.some(proc => proc.ProcessId === job.pid || proc.ParentProcessId === job.pid)) {
        // Confirm that the runner is gone before failing its job.
        try { if (!job.pid) throw new Error(); process.kill(job.pid, 0) }
        catch {
          job.state = 'failed'
          job.detail = 'Runner exited without a final result. See the build log.'
          job.finishedAt = Date.now()
          changed = true
        }
      }
    }
    if (changed) await save()

    // Re-read once per waiting job, including jobs saved before association matching was added.
    waiting.clear()
    const eligible = new Map<Job, Engine[]>()
    const queued = queuedJobs(queue.jobs, queue.sort ?? 'manual')
    for (const job of queued) {
      try {
        const association = projectAssociation(job.project, job.plan?.projectFile)
        const matches = installations.filter(e => e.ready && e.canBuild &&
          (!e.managed || e.managed.state === 'ready') && matchesEngine(e, association))
        if (association && !matches.length) {
          waiting.set(job.id, 'Waiting for Unreal Engine ' + association)
        }
        eligible.set(job, matches)
      } catch (error) { waiting.set(job.id, (error as Error).message) }
    }
    if (queue.paused) { gate.clear(); return }
    gate.begin(Date.now(), queued.map(job => job.id),
      queue.jobs.filter(job => job.state === 'running')
      .map(job => ({ paths: [job.project, job.root!], startedAt: job.startedAt! })))
    for (const [index, engine] of installations.entries()) {
      if (engine.activity.length ||
          queue.jobs.some(job => job.state === 'running' && key(job.root!) === key(engine.root))) continue
      const job = queued.find(candidate =>
        candidate.state === 'queued' && eligible.get(candidate)?.includes(engine) &&
        !rows.some(row => key(row.CommandLine ?? '').includes(key(candidate.project) + '\\')) &&
        !queue.jobs.some(active => active.state === 'running' && key(active.project) === key(candidate.project)) &&
        !gate.check(candidate.id, candidate.project, engine.root))
      if (!job) continue
      gate.start(job.id, [job.project, engine.root])
      const home = join(process.env.LOCALAPPDATA!, 'Orca Unreal Build View', 'jobs', job.id)
      mkdirSync(home, { recursive: true })
      Object.assign(job, { root: engine.root, state: 'running', startedAt: Date.now(),
        output: join(home, 'build.log'), detail: 'Starting Editor build' })
      await save()
      try {
        const runner = launch(job, home, 8100 + index)
        await new Promise<void>((resolve, reject) => {
          runner.once('spawn', resolve)
          runner.once('error', reject)
        })
        if (runner.pid !== undefined) job.pid = runner.pid
        runner.unref()
      } catch (error) {
        job.state = 'failed'
        job.detail = (error as Error).message
        job.finishedAt = Date.now()
      }
      await save()
    }
  }

  orca.panels.handle('build.view', () => serial(async () => { await tick(); return snapshot() }))
  orca.panels.handle('build.enqueue', input => serial(async () => {
    const { project, plan, kind } = resolveProject(input)
    queue.jobs.push({ id:randomUUID(), project, plan, kind, tests:input.tests,
      state:'queued', done:0, queuedAt:Date.now() })
    await save()
    lastScan = 0
    await tick()
    return snapshot()
  }))

  orca.panels.handle('build.pause', ({ paused }) => serial(async () => {
    if (typeof paused !== 'boolean') throw new Error('Invalid pause state.')
    queue.paused = paused
    await save()
    lastScan = 0
    await tick()
    return snapshot()
  }))

  const saveOrder = async (jobs: Job[]) => {
    queue.jobs = [...queue.jobs.filter(job => job.state !== 'queued'), ...jobs]
    await save()
    return snapshot()
  }
  orca.panels.handle('build.reorder', ({ id, before }) => serial(async () => {
    const jobs = queuedJobs(queue.jobs, queue.sort ?? 'manual')
    const index = jobs.findIndex(job => job.id === id)
    if (index < 0) throw new Error('This job is no longer waiting.')
    if (id === before) return snapshot()
    const [job] = jobs.splice(index, 1)
    const destination = before === null ? jobs.length : jobs.findIndex(item => item.id === before)
    if (destination < 0) throw new Error('The target job is no longer waiting.')
    jobs.splice(destination, 0, job)
    queue.sort = 'manual'
    return saveOrder(jobs)
  }))
  orca.panels.handle('build.move', ({ id, move }) => serial(async () => {
    const jobs = queue.jobs.filter(job => job.state === 'queued')
    if (move !== 'remove' || !jobs.some(job=>job.id===id)) throw new Error('This job is no longer waiting.')
    return saveOrder(jobs.filter(job=>job.id!==id))
  }))
  orca.panels.handle('build.start', ({ id }) => serial(async () => {
    const job = queue.jobs.find(item => item.id === id && item.state === 'queued')
    if (!job) throw new Error('This job is no longer waiting.')
    gate.force(id)
    lastScan = 0
    await tick()
    return snapshot()
  }))
  orca.panels.handle('build.sort', ({ mode }) => serial(async () => {
    if (!['manual','shortest','longest'].includes(mode)) throw new Error('Invalid sort order.')
    queue.sort = mode
    await save()
    return snapshot()
  }))
  orca.panels.handle('build.setup', input => serial(async () => {
    const setup = checkSetup(input)
    let managed = registry.managed
    if (input.registerSecondary) {
      const root = secondaryRoots().find(path => path === input.registerSecondary)
      if (!root || managed.some(e=>key(e.root)===key(root))) throw new Error('Select an available secondary copy.')
      const existing: ManagedEngine = { id:randomUUID(), root, state:'ready' }
      registerExisting(existing)
      managed = [...managed, existing]
    }
    await remember({ ...registry, setup, managed })
    return snapshot()
  }))
  orca.panels.handle('build.volumes', () => volumes())
  orca.panels.handle('build.preview', ({ root }) => serial(async () => {
    if (!registry.setup) throw new Error('Save installation setup first.')
    return previewDestination(registry.setup, root, roots())
  }))
  orca.panels.handle('build.install', ({ root }) => serial(async () => {
    if (!registry.setup) throw new Error('Save installation setup first.')
    if (registry.managed.some(engine => engine.state === 'copying' || engine.state === 'removing')) {
      throw new Error('Wait for the current installation operation to finish.')
    }
    const setup = checkSetup(registry.setup)
    const dest = previewDestination(setup, root, roots())
    if (dest.free < dest.estimated) throw new Error('There is less than 30 GiB free on the destination drive.')
    const identifiers = installations.find(engine => key(engine.root) === key(setup.source))?.identifiers
    const install: ManagedEngine = { id:randomUUID(), root:dest.root, state:'copying', identifiers }
    await remember({ ...registry, managed:[...registry.managed, install] })
    void copyEngine(setup.source, install).then(() => finishInstall(install.id, 'ready'), error =>
      finishInstall(install.id, 'failed', (error as Error).message + ' Partial files may remain in .orca-copy-' + install.id)
    ).catch(console.error)
    return snapshot()
  }))
  orca.panels.handle('build.uninstall', ({ id }) => serial(async () => {
    const install = registry.managed.find(engine=>engine.id===id)
    if (!install || install.state !== 'ready' || !ownedEngine(install)) {
      throw new Error('Only complete copies made by this plugin can be removed here.')
    }
    const active = engines([install.root], await processes())[0]
    if (active.activity.length || queue.jobs.some(job=>job.state==='running' && key(job.root!)===key(install.root))) {
      throw new Error('This installation is in use.')
    }
    if (registry.setup && key(registry.setup.source)===key(install.root)) throw new Error('Choose another source in Edit setup first.')
    await remember({ ...registry, managed:registry.managed.map(engine=>engine.id===id ? { ...engine,state:'removing' } : engine) })
    void removeEngine(install).then(() => finishInstall(id, 'removed'), error =>
      finishInstall(id, ownedEngine(install) ? 'ready' : 'failed', (error as Error).message)
    ).catch(console.error)
    return snapshot()
  }))

  timer = setInterval(() => void serial(tick).catch(console.error), 3500)
  timer.unref()
}

export function deactivate(): void { clearInterval(timer) }
