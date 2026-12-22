import { assert, test } from 'orca/testing'
import { DriveGate, OUTSIDE_LOAD_CAP_MS, SETTLE_MS, diskOf, driveOf, record, saturated, type DiskCounter, type DiskHistory } from './drives.ts'

const disks = ['0 C:', '1 D: E:']
const junctions: Record<string, string> = { 'C:\\Users\\Dev\\Desktop\\Game': 'D:\\Worktrees\\Game' }
const resolve = (path: string) => junctions[path] ?? path

/** Feeds raw counters every 3 s, with each disk busy for the given fraction of each interval. */
function feed(target: { record(counters: DiskCounter[], now: number): void } | DiskHistory,
  busy: Record<string, number[]>, start = 0): number {
  const steps = Math.max(...Object.values(busy).map(list => list.length))
  const idle = new Map<string, number>()
  let now = start
  const push = (counters: DiskCounter[]) => target instanceof Map ? record(target, counters, now) : target.record(counters, now)
  const stamp = () => now * 10000
  push(Object.keys(busy).map(name => ({ name, idle: 0, stamp: stamp() })))
  for (let step = 0; step < steps; step++) {
    now += 3000
    push(Object.entries(busy).map(([name, list]) => {
      const total = (idle.get(name) ?? 0) + (1 - (list[step] ?? 0)) * 3000 * 10000
      idle.set(name, total)
      return { name, idle: total, stamp: stamp() }
    }))
  }
  return now
}

test('maps a path, including a junction, to the physical disk that stores it', () => {
  assert.equal(driveOf('d:/Projects/Game', resolve), 'D:')
  assert.equal(driveOf('C:\\Users\\Dev\\Desktop\\Game', resolve), 'D:')
  assert.equal(driveOf('\\\\?\\E:\\Engines\\UE_5.8', resolve), 'E:')
  assert.equal(driveOf('\\\\server\\share\\Game', resolve), undefined)
  assert.equal(diskOf('E:', disks), '1 D: E:')
  assert.equal(diskOf('c:', disks), '0 C:')
  assert.equal(diskOf('F:', disks), undefined)
})

test('holds for sustained saturation but not for a short burst', () => {
  const sustained: DiskHistory = new Map()
  let now = feed(sustained, { '1 D:': [1, 1, .95, .6, 1, 1] })
  assert.equal(saturated(sustained, '1 D:', now), true)
  const burst: DiskHistory = new Map()
  now = feed(burst, { '1 D:': [1, .3, .2, 1, .4, .3] })
  assert.equal(saturated(burst, '1 D:', now), false)
  const short: DiskHistory = new Map()
  now = feed(short, { '1 D:': [1, 1] })
  assert.equal(saturated(short, '1 D:', now), false, 'needs at least 10 s of samples')
  const calmed: DiskHistory = new Map()
  now = feed(calmed, { '1 D:': [1, 1, 1, 1, 1, 0, 0, 0, 0] })
  assert.equal(saturated(calmed, '1 D:', now), false, 'releases once the last 15 s calm down')
})

test('holds a job on a saturated drive, honours Start now, and caps outside load', () => {
  const gate = new DriveGate(resolve)
  const job = { id: 'a', project: 'C:\\Users\\Dev\\Desktop\\Game' }
  let now = feed(gate, { '0 C:': [0, 0, 0, 0, 0], '1 D: E:': [1, 1, 1, 1, 1] })
  gate.begin(now, [])
  assert.deepEqual(gate.check(job, 'C:\\Engines\\UE_5.8'), { drive: 'D:', since: now })
  assert.equal(gate.check({ ...job, force: true }, 'C:\\Engines\\UE_5.8'), undefined)
  gate.end()
  assert.deepEqual(gate.hold('a'), { drive: 'D:', since: now })
  const since = now

  // An engine on the busy disk holds a project on a calm one.
  assert.equal(gate.check({ id: 'b', project: 'C:\\Projects\\Other' }, 'E:\\Engines\\UE_5.8')?.drive, 'E:')

  // Outside load keeps the original hold time, then the cap lets the job start.
  now = feed(gate, { '0 C:': [0, 0, 0, 0, 0], '1 D: E:': [1, 1, 1, 1, 1] }, since + OUTSIDE_LOAD_CAP_MS - 15000)
  gate.begin(now, [])
  assert.equal(gate.check(job, 'C:\\Engines\\UE_5.8'), undefined)
  gate.end()
  assert.equal(gate.hold('a'), undefined)
})

test('waits for the queue’s own build on the same disk without a cap', () => {
  const gate = new DriveGate(resolve)
  const job = { id: 'a', project: 'D:\\Worktrees\\Second' }
  let now = feed(gate, { '1 D:': [0, 0, 0, 0, 0] })
  gate.begin(now, [])
  assert.equal(gate.check(job, 'C:\\UE_5.8'), undefined)
  // A build started earlier in the same pass takes the drive before the counters show it.
  gate.start(['D:\\Worktrees\\First', 'C:\\UE_5.8'])
  assert.equal(gate.check(job, 'C:\\UE_5.8')?.drive, 'D:')
  gate.end()

  // Long after the start, the running build keeps the disk saturated; the hold never ages.
  now = feed(gate, { '1 D:': [1, 1, 1, 1, 1] }, now + OUTSIDE_LOAD_CAP_MS)
  gate.begin(now, [{ paths: ['D:\\Worktrees\\First', 'C:\\UE_5.8'], startedAt: now - OUTSIDE_LOAD_CAP_MS * 2 }])
  assert.deepEqual(gate.check(job, 'C:\\UE_5.8'), { drive: 'D:', since: now })
  gate.end()

  // When the build has calmed after its settle period, the job starts.
  now = feed(gate, { '1 D:': [0, 0, 0, 0, 0] }, now)
  gate.begin(now, [{ paths: ['D:\\Worktrees\\First', 'C:\\UE_5.8'], startedAt: now - SETTLE_MS }])
  assert.equal(gate.check(job, 'C:\\UE_5.8'), undefined)
})
