import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import { dirname, isAbsolute, normalize } from 'node:path'
import type { BuildProgress } from './protocol.ts'

function logSlices(path: string, headerBytes: number) {
  const file = openSync(path, 'r')
  try {
    const size = fstatSync(file).size
    const prefix = Buffer.alloc(2)
    readSync(file, prefix, 0, 2, 0)
    const wide = prefix[0] === 0xff && prefix[1] === 0xfe
    const offset = Math.max(0, size - 32768)
    const start = wide ? offset - offset % 2 : offset
    const header = Buffer.alloc(Math.min(size, headerBytes))
    const tail = Buffer.alloc(size - start)
    const encoding = wide ? 'utf16le' : 'utf8'
    return {
      header: header.toString(encoding, 0, readSync(file, header, 0, header.length, 0)),
      tail: tail.toString(encoding, 0, readSync(file, tail, 0, tail.length, start))
    }
  } finally { closeSync(file) }
}

export function buildProgress(path: string): BuildProgress | undefined {
  try { return parseBuildOutput(logSlices(path, 0).tail) }
  catch { return undefined }
}

export function externalProgress(path: string, workspace: string, since: number): BuildProgress | undefined {
  try {
    const { header, tail } = logSlices(path, 8192)
    const start = /^Log started at .*?\(([^)]+)\)/m.exec(header)?.[1]
    const project = /^Resolved project argument .*? to (.+?\.uproject)\s*$/im.exec(header)?.[1]
    if (!start || !project || !isAbsolute(project) ||
        normalize(dirname(project)).toLowerCase() !== normalize(workspace).toLowerCase() ||
        !Number.isFinite(since) || Math.abs(Date.parse(start) - since) > 10000 ||
        !Number.isFinite(Date.parse(start))) return undefined
    return parseBuildOutput(tail)
  } catch { return undefined }
}

export function parseBuildOutput(text: string): BuildProgress | undefined {
  let progress: BuildProgress | undefined
  for (const raw of text.replace(/^\uFEFF/, '').split(/\r?\n/).slice(0, -1)) {
    const line = raw.trim()
    if (/(?:already running, waiting|waiting for (?:another|existing).*(?:instance|script)|waiting for.*mutex)/i.test(line)) {
      progress = { message: 'Waiting for Unreal’s build lock' }
    } else if (/^Running UnrealBuildTool:/i.test(line)) {
      progress = { message: 'Starting UnrealBuildTool' }
    } else if (/^(?:Parsing headers|Running (?:Internal )?UnrealHeaderTool)/i.test(line)) {
      progress = { message: 'Generating headers' }
    } else if (/^Target is up to date/i.test(line)) {
      progress = { message: 'Target is up to date' }
    } else {
      const action = /^\[(\d+)\/(\d+)\]\s+(.+)/.exec(line)
      if (action) {
        const completed = Number(action[1])
        const total = Number(action[2])
        if (total > 0 && completed <= total) {
          progress = { completed, total, message: action[3].slice(0, 160) }
        }
      } else if (/^Building .*Editor\.\.\./i.test(line)) {
        progress = { message: 'Preparing Editor build' }
      }
    }
  }
  return progress
}
