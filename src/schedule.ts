import type { Job, SortMode } from './protocol.ts'

export function estimate(job: Job, records: Job[]) {
  const samples = records.filter(r => r.state === 'passed' && r.tests === job.tests &&
    r.project === job.project && r.plan?.projectFile === job.plan?.projectFile &&
    r.plan?.editorTarget === job.plan?.editorTarget && r.plan?.testFilter === job.plan?.testFilter &&
    r.plan?.useProjectScripts === job.plan?.useProjectScripts &&
    r.kind && r.kind === job.kind && r.startedAt && r.finishedAt && r.finishedAt > r.startedAt)
    .sort((a,b) => b.finishedAt! - a.finishedAt!).slice(0,12)
    .map(r => (r.finishedAt! - r.startedAt!) / 60000).sort((a,b) => a-b)
  if (samples.length < 3) return undefined
  const low = Math.max(1,Math.floor(samples[Math.floor((samples.length-1)*.2)]))
  const high = Math.max(low,Math.ceil(samples[Math.ceil((samples.length-1)*.8)]))
  const minutes = samples[Math.floor(samples.length/2)]
  return { low, high, minutes, samples:samples.length }
}

export function queuedJobs(records: Job[], mode: SortMode): Job[] {
  const queued = records.filter(job => job.state==='queued')
  if (mode==='manual') return queued
  const timed = queued.map(job=>({job, duration:estimate(job,records)?.minutes}))
  timed.sort((a,b)=>{
    if(a.duration===undefined) return b.duration===undefined?0:1
    if(b.duration===undefined) return -1
    return (mode==='shortest'?1:-1)*(a.duration-b.duration)
  })
  return timed.map(item=>item.job)
}
