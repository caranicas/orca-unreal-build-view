import { realpathSync } from 'node:fs'

/** One raw Windows PhysicalDisk counter row: idle time and its clock, both in 100 ns units. */
export type DiskCounter = { name: string; idle: number; stamp: number }
type Interval = { end: number; span: number; busy: number }
export type DiskHistory = Map<string, { last: DiskCounter; intervals: Interval[] }>

// A spinning disk shared by two heavy jobs slows far more than 2×, so hold work on a disk that is
// saturated now. Busy means at least 85% of the time had I/O outstanding. Require that for at
// least two thirds of the last 15 s, measured over at least 10 s, so one burst does not hold a job.
export const WINDOW_MS = 15000
export const COVERAGE_MS = 10000
export const BUSY = 0.85
export const MOSTLY = 2 / 3
// Load from an outside reader (an open Editor, a checkout, a backup) can last indefinitely.
// After this long a held job starts anyway. Load from this queue's own build ends with that build.
export const OUTSIDE_LOAD_CAP_MS = 20 * 60000

/** Turns two raw counter readings per disk into time-stamped busy intervals. */
export function record(history: DiskHistory, counters: DiskCounter[], now: number): void {
  // An empty read is a failed query, not a host without disks. Keep the window it would erase.
  if (!counters.length) return
  const seen = new Set<string>()
  for (const counter of counters) {
    if (/^_total$/i.test(counter.name)) continue
    seen.add(counter.name)
    const entry = history.get(counter.name)
    if (!entry) { history.set(counter.name, { last: counter, intervals: [] }); continue }
    const elapsed = counter.stamp - entry.last.stamp
    if (elapsed > 0) {
      const idle = Math.min(1, Math.max(0, (counter.idle - entry.last.idle) / elapsed))
      entry.intervals.push({ end: now, span: elapsed / 10000, busy: 1 - idle })
    }
    entry.last = counter
    entry.intervals = entry.intervals.filter(item => item.end > now - WINDOW_MS)
  }
  for (const name of history.keys()) if (!seen.has(name)) history.delete(name)
}

/** True when most of the recent window was spent at or above the busy threshold. */
export function saturated(history: DiskHistory, disk: string, now: number): boolean {
  let covered = 0
  let busy = 0
  for (const item of history.get(disk)?.intervals ?? []) {
    // Count only the part of each interval that falls inside the window.
    const span = Math.min(item.span, item.end - (now - WINDOW_MS))
    if (span <= 0) continue
    covered += span
    if (item.busy >= BUSY) busy += span
  }
  return covered >= COVERAGE_MS && busy >= covered * MOSTLY
}

/** The drive letter that stores a path, following junctions and symbolic links. */
export function driveOf(path: string, resolve: (path: string) => string = realpathSync.native): string | undefined {
  let real = path
  try { real = resolve(path) } catch { /* Use the path as written when it cannot be resolved. */ }
  return /^(?:\\\\\?\\)?([a-z]):/i.exec(real)?.[1]?.toUpperCase().concat(':')
}

/** The PhysicalDisk instance holding a drive letter. Instance names look like "1 D: E:". */
export function diskOf(drive: string, disks: Iterable<string>): string | undefined {
  for (const disk of disks) {
    if (disk.split(/\s+/).slice(1).some(part => part.toUpperCase() === drive.toUpperCase())) return disk
  }
  return undefined
}

// A build that just started reads little until UnrealBuildTool begins compiling, so the window
// cannot see it yet. Treat its drive as taken for this long after the start.
export const SETTLE_MS = 30000

export type Hold = { drive: string }
type Started = { disks: string[]; startedAt: number }

/** Decides which queued jobs wait for a saturated drive. One instance lives for the worker. */
export class DriveGate {
  readonly history: DiskHistory = new Map()
  // Shown holds and outside-load clocks persist until a check clears them or the job leaves the queue,
  // so a pass where every engine is busy, or another job takes the free engine, does not reset them.
  private holds = new Map<string, Hold>()
  private clocks = new Map<string, Map<string, number>>()
  private overrides = new Set<string>()
  // Drive letters depend only on the path and its junctions, so they are cached for the worker's life.
  private drives = new Map<string, string | undefined>()
  private running: Started[] = []
  private now = 0

  constructor(private readonly resolve: (path: string) => string = realpathSync.native) {}

  record(counters: DiskCounter[], now: number): void { record(this.history, counters, now) }

  /** The disk identity for a path: its PhysicalDisk instance, or its letter without counters. */
  private disk(path: string): { drive: string; disk: string } | undefined {
    if (!this.drives.has(path)) this.drives.set(path, driveOf(path, this.resolve))
    const drive = this.drives.get(path)
    return drive ? { drive, disk: diskOf(drive, this.history.keys()) ?? drive } : undefined
  }

  /** Starts a dispatch pass with the queue's waiting job ids and its running jobs' paths. */
  begin(now: number, queued: string[], running: { paths: string[]; startedAt: number }[]): void {
    this.now = now
    const waiting = new Set(queued)
    for (const map of [this.holds, this.clocks]) for (const id of map.keys()) if (!waiting.has(id)) map.delete(id)
    for (const id of this.overrides) if (!waiting.has(id)) this.overrides.delete(id)
    this.running = running.map(job => this.started(job.paths, job.startedAt))
  }

  private started(paths: string[], startedAt: number): Started {
    return { disks: paths.flatMap(path => this.disk(path)?.disk ?? []), startedAt }
  }

  /** Records a job started during this pass so the next free engine sees its drive as taken. */
  start(id: string, paths: string[]): void {
    this.holds.delete(id)
    this.clocks.delete(id)
    this.running.push(this.started(paths, this.now))
  }

  /** Lets a waiting job start at its next check despite a saturated drive. Not persisted. */
  force(id: string): void { this.overrides.add(id) }

  /** The hold for a job on an engine root, or undefined when the job may start now. */
  check(id: string, project: string, root: string): Hold | undefined {
    if (this.overrides.delete(id)) { this.holds.delete(id); return undefined }
    const clocks = this.clocks.get(id) ?? new Map<string, number>()
    this.clocks.set(id, clocks)
    for (const path of [project, root]) {
      const target = this.disk(path)
      if (!target) continue
      const own = this.running.filter(item => item.disks.includes(target.disk))
      const settling = own.some(item => this.now - item.startedAt < SETTLE_MS)
      if (!settling && !saturated(this.history, target.disk, this.now)) { clocks.delete(target.disk); continue }
      if (own.length) {
        // Load from this queue's own build ends with that build, so it never runs the cap.
        clocks.delete(target.disk)
      } else {
        const since = clocks.get(target.disk) ?? this.now
        clocks.set(target.disk, since)
        if (this.now - since >= OUTSIDE_LOAD_CAP_MS) continue
      }
      const hold = { drive: target.drive }
      this.holds.set(id, hold)
      return hold
    }
    this.holds.delete(id)
    return undefined
  }

  clear(): void { this.holds.clear(); this.clocks.clear(); this.overrides.clear() }
  hold(id: string): Hold | undefined { return this.holds.get(id) }
}
