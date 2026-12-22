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

test('keeps the window when one counter read comes back empty', () => {
  const history: DiskHistory = new Map()
  const now = feed(history, { '1 D:': [1, 1, 1, 1, 1] })
  record(history, [], now + 3000)
  assert.equal(saturated(history, '1 D:', now + 3000), true)
})

test('holds a job on a saturated drive and lets Start now through once', () => {
  const gate = new DriveGate(resolve)
  const project = 'C:\\Users\\Dev\\Desktop\\Game'
  const now = feed(gate, { '0 C:': [0, 0, 0, 0, 0], '1 D: E:': [1, 1, 1, 1, 1] })
  gate.begin(now, ['a', 'b'], [])
  assert.deepEqual(gate.check('a', project, 'C:\\Engines\\UE_5.8'), { drive: 'D:' })
  assert.deepEqual(gate.hold('a'), { drive: 'D:' })
  // An engine on the busy disk holds a project on a calm one.
  assert.deepEqual(gate.check('b', 'C:\\Projects\\Other', 'E:\\Engines\\UE_5.8'), { drive: 'E:' })

  gate.force('a')
  assert.equal(gate.check('a', project, 'C:\\Engines\\UE_5.8'), undefined)
  assert.equal(gate.hold('a'), undefined)
  assert.deepEqual(gate.check('a', project, 'C:\\Engines\\UE_5.8'), { drive: 'D:' }, 'the override is used once')
})

test('caps outside load even when some passes skip the job', () => {
  const gate = new DriveGate(resolve)
  const project = 'D:\\Game'
  let now = feed(gate, { '1 D:': [1, 1, 1, 1, 1] })
  gate.begin(now, ['a'], [])
  assert.deepEqual(gate.check('a', project, 'C:\\UE_5.8'), { drive: 'D:' })

  // Passes with no free engine never check the job; its hold and clock carry over.
  const end = now + OUTSIDE_LOAD_CAP_MS
  while (now < end - 15000) {
    now = feed(gate, { '1 D:': [1, 1, 1, 1, 1] }, now)
    gate.begin(now, ['a'], [])
    assert.deepEqual(gate.hold('a'), { drive: 'D:' })
  }
  now = feed(gate, { '1 D:': [1, 1, 1, 1, 1] }, end - 15000)
  gate.begin(now, ['a'], [])
  assert.equal(gate.check('a', project, 'C:\\UE_5.8'), undefined)

  // Leaving the queue drops the hold.
  gate.begin(now, [], [])
  assert.equal(gate.hold('a'), undefined)
})

test('waits for the queue’s own build without a cap or resetting another disk’s clock', () => {
  const gate = new DriveGate(resolve)
  const project = 'D:\\Worktrees\\Second'
  let now = feed(gate, { '0 C:': [0, 0, 0, 0, 0], '1 D:': [0, 0, 0, 0, 0] })
  gate.begin(now, ['a'], [])
  assert.equal(gate.check('a', project, 'C:\\UE_5.8'), undefined)
  // A build started earlier in the same pass takes the drive before the counters show it.
  gate.start('first', ['D:\\Worktrees\\First', 'C:\\UE_5.8'])
  assert.deepEqual(gate.check('a', project, 'C:\\UE_5.8'), { drive: 'D:' })

  // Long after the start, the running build keeps the disk saturated; the hold never ages out.
  now = feed(gate, { '0 C:': [0, 0, 0, 0, 0], '1 D:': [1, 1, 1, 1, 1] }, now + OUTSIDE_LOAD_CAP_MS)
  gate.begin(now, ['a'], [{ paths: ['D:\\Worktrees\\First', 'C:\\UE_5.8'], startedAt: now - OUTSIDE_LOAD_CAP_MS * 2 }])
  assert.deepEqual(gate.check('a', project, 'C:\\UE_5.8'), { drive: 'D:' })

  // When the build has calmed after its settle period, the job starts.
  now = feed(gate, { '0 C:': [0, 0, 0, 0, 0], '1 D:': [0, 0, 0, 0, 0] }, now)
  gate.begin(now, ['a'], [{ paths: ['D:\\Worktrees\\First', 'C:\\UE_5.8'], startedAt: now - SETTLE_MS }])
  assert.equal(gate.check('a', project, 'C:\\UE_5.8'), undefined)
})

test('keeps the outside-load clock per disk', () => {
  const gate = new DriveGate(resolve)
  // The project disk is checked first, so the queue's own build there must not restart the engine disk's clock.
  const project = 'C:\\Game'
  const engine = 'D:\\UE_5.8'
  let now = feed(gate, { '0 C:': [0, 0, 0, 0, 0], '1 D:': [1, 1, 1, 1, 1] })
  gate.begin(now, ['a'], [])
  assert.deepEqual(gate.check('a', project, engine), { drive: 'D:' })
  // Most of the cap later, the queue's own build fills C: while outside load continues on D:.
  now = feed(gate, { '0 C:': [1, 1, 1, 1, 1], '1 D:': [1, 1, 1, 1, 1] }, now + OUTSIDE_LOAD_CAP_MS - 30000)
  gate.begin(now, ['a'], [{ paths: ['C:\\Other', 'E:\\UE'], startedAt: now - SETTLE_MS * 4 }])
  assert.deepEqual(gate.check('a', project, engine), { drive: 'C:' })
  now = feed(gate, { '0 C:': [0, 0, 0, 0, 0], '1 D:': [1, 1, 1, 1, 1] }, now)
  gate.begin(now, ['a'], [])
  assert.equal(gate.check('a', project, engine), undefined, 'the D: clock kept running')
})
