import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statfsSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, normalize, parse } from 'node:path'
import type { ManagedEngine, Setup, Volume } from './protocol.ts'
import { canBuild, endpointsReady, engineVersion, key } from './windows.ts'

const marker = '.orca-unreal-build-view.json'
const gib = 1024 ** 3

export function localFolder(value: unknown): string {
  if (typeof value !== 'string') throw new Error('Enter a Windows drive and folder.')
  const folder = value.trim().replaceAll('/', '\\')
  if (!/^[A-Z]:\\[^\\]/i.test(folder) || /[<>:"|?*\x00-\x1f]/.test(folder.slice(2)) ||
      folder.slice(3).split('\\').some(part => part === '.' || part === '..' || /[ .]$/.test(part))) {
    throw new Error('Enter an absolute Windows folder, such as D:\\Unreal Engines.')
  }
  return normalize(folder).replace(/\\+$/, '')
}

function existingAncestor(path: string): string {
  let folder = path
  while (!existsSync(folder)) {
    const parent = dirname(folder)
    if (parent === folder) throw new Error('The destination drive is unavailable.')
    folder = parent
  }
  return folder
}

export function verifiedAncestor(path: string): string {
  const ancestor = existingAncestor(path)
  if (key(realpathSync(ancestor)) !== key(ancestor)) {
    throw new Error('Choose a destination that does not go through a junction or symbolic link.')
  }
  return ancestor
}

export function checkSetup(input: Setup): Setup {
  const source = realpathSync(localFolder(input.source))
  if (!endpointsReady(source) || !canBuild(source)) throw new Error('Select a complete Unreal Engine installation.')
  const managedRoot = localFolder(input.managedRoot)
  verifiedAncestor(managedRoot)
  if (key(managedRoot) === key(source) || key(managedRoot).startsWith(key(source) + '\\')) {
    throw new Error('Choose a destination outside the source installation.')
  }
  return { source, managedRoot }
}

export function volumes(): Volume[] {
  const result: Volume[] = []
  for (const letter of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') {
    const drive = letter + ':'
    try {
      const stats = statfsSync(drive + '\\', { bigint: true })
      if (stats.blocks > 0) result.push({ drive, free: Number(stats.bavail * stats.bsize), total: Number(stats.blocks * stats.bsize) })
    } catch { /* Drive absent or unavailable. */ }
  }
  return result
}

export function previewDestination(setup: Setup, input: unknown, roots: string[]) {
  const root = localFolder(input)
  const existing = verifiedAncestor(root)
  if (existsSync(root)) throw new Error('Choose a new folder. That destination already exists.')
  const blocked = [setup.source, ...roots].some(engine =>
    key(root) === key(engine) || key(root).startsWith(key(engine) + '\\') || key(engine).startsWith(key(root) + '\\')
  )
  if (blocked || !isAbsolute(root)) throw new Error('Choose a folder separate from existing Unreal installations.')
  const stats = statfsSync(existing, { bigint: true })
  const free = Number(stats.bavail * stats.bsize)
  const total = Number(stats.blocks * stats.bsize)
  return { root, drive: parse(root).root.slice(0, 2).toUpperCase(), free, total, estimated: Math.ceil(30 * gib) }
}

export function suggestion(setup: Setup, roots: string[]) {
  const version = engineVersion(setup.source)?.split('.').slice(0, 2).join('.')
  if (!version) return undefined
  let index = 1
  let root = ''
  do {
    root = join(setup.managedRoot, 'UE_' + version + '-' + String(index++).padStart(2, '0'))
  } while (existsSync(root) || roots.some(other => key(other) === key(root)))
  return root
}

export async function copyEngine(source: string, install: ManagedEngine) {
  const parent = dirname(install.root)
  mkdirSync(parent, { recursive: true })
  verifiedAncestor(parent)
  const stage = join(parent, '.orca-copy-' + install.id)
  mkdirSync(stage)
  writeFileSync(join(stage, marker), JSON.stringify({ id: install.id, root: install.root }), { flag:'wx' })
  // A staged copy is never advertised as a usable engine.
  await new Promise<void>((resolve, reject) => {
    execFile(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'robocopy.exe'), [source, stage, '/E', '/XJ', '/XD', '.egstore', '/XF', marker,
      '/R:1', '/W:1', '/MT:4', '/NFL', '/NDL', '/NP'], { windowsHide:true },
    (error, stdout) => {
      const code = error?.code
      if (typeof code === 'number' && code < 8) resolve()
      else if (error) reject(new Error('Engine copy failed. ' + stdout.trim().split(/\r?\n/).slice(-2).join(' ').slice(0,200)))
      else resolve()
    })
  })
  if (!endpointsReady(stage) || !canBuild(stage)) throw new Error('The copied engine did not pass the installation check.')
  if (existsSync(install.root)) throw new Error('The destination was created by another process during the copy.')
  verifiedAncestor(stage)
  renameSync(stage, install.root)
}

export function registerExisting(install: ManagedEngine) {
  if (!endpointsReady(install.root) || !canBuild(install.root)) throw new Error('The existing copy is unavailable.')
  verifiedAncestor(install.root)
  if (!ownedEngine(install)) {
    writeFileSync(join(install.root, marker), JSON.stringify({ id: install.id, root: install.root }), { flag:'wx' })
  }
}

export function ownedEngine(install: ManagedEngine) {
  try {
    if (key(realpathSync(install.root)) !== key(install.root)) return false
    const value = JSON.parse(readFileSync(join(install.root, marker), 'utf8'))
    return value.id === install.id && key(value.root) === key(install.root)
  } catch { return false }
}

export async function removeEngine(install: ManagedEngine) {
  if (!ownedEngine(install)) throw new Error('The ownership marker is missing. No files were removed.')
  const isolated = join(dirname(install.root), '.orca-remove-' + install.id + '-' + basename(install.root))
  if (existsSync(isolated)) throw new Error('An earlier removal needs attention at ' + isolated)
  renameSync(install.root, isolated)
  try {
    if (key(realpathSync(isolated)) !== key(isolated)) throw new Error('Unexpected removal path.')
    await rm(isolated, { recursive:true, force:false, maxRetries:2 })
  } catch { throw new Error('Removal could not finish. Remaining files are at ' + isolated) }
}
