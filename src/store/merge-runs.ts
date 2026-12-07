import type { ExitCode, RetestEvent } from '../protocol/events.ts'
import type { Failure, SourceLocation } from '../protocol/failures.ts'
import type { BrowserInfo, FileResult, Narrowed, RunResult } from '../protocol/result.ts'
import type { RunFolder } from './read-run-folder.ts'
import type { RunStore } from './run-store.ts'
import { randomUUID } from 'node:crypto'
import { withAlso } from '../protocol/failures.ts'
import { defaultTimeouts } from '../protocol/timeouts.ts'
import { runEvidence } from '../runner/evidence-status.ts'
import { countTests, runStatus } from '../runner/outcome.ts'
import { listWords } from '../shared/list-words.ts'
import { eventArtifactReferences, readArtifactFile, resultArtifactReferences } from './artifacts.ts'
import { RunFolderReadError } from './rebuild-result.ts'
export type ShareFolder = { readonly shown: string; readonly directory: string; readonly folder: RunFolder }
export type MergedRun = { readonly result: RunResult; readonly events: RetestEvent[]; readonly warnings: string[]; readonly source: 'result.json' | 'events.jsonl' }
const severity: Record<ExitCode, number> = { 0: 0, 1: 1, 2: 2, 130: 3, 143: 4 }
const runEvents: ReadonlySet<RetestEvent['type']> = new Set(['run.started', 'run.finished', 'run.outcome', 'run.narrowed'])
const maxCopyBytes = 256 * 1024 * 1024

/** Merges share folders into one run. Missing shares fail by name so a merged run never passes without them (R4). */
export function mergeRuns(shares: readonly ShareFolder[]): MergedRun {
  const ordered = orderShares(shares)
  const results = ordered.map((share) => share.folder.result)
  const first = results[0]
  if (first === undefined) throw new RunFolderReadError('Name at least one run folder to merge.')
  const { files, skipped } = mergeFiles(ordered)
  const complete = results.every((item) => item.complete)
  const worst = results.reduce<ExitCode>((max, item) => (severity[item.exitCode] > severity[max] ? item.exitCode : max), 0)
  const exitCode: ExitCode = !complete && severity[worst] < severity[2] ? 2 : worst
  const browsers = uniqueBy(results.flatMap((item) => item.browsers ?? (item.browser === null ? [] : [item.browser])), (b: BrowserInfo) => `${b.app ?? ''}\n${b.target?.name ?? ''}\n${b.executablePath}`)
  const [natives, [firstFailure, ...moreFailures]] = [results.flatMap((item) => item.natives ?? []), results.flatMap((item) => (item.failure === undefined ? [] : [item.failure]))]
  const narrowedList = results.flatMap((item) => (item.narrowed === undefined ? [] : [item.narrowed]))
  const narrowed: Narrowed | undefined = narrowedList.length === 0 ? undefined : { only: uniqueBy(narrowedList.flatMap((entry) => entry.only), (l: SourceLocation) => `${l.file}:${l.line}:${l.column}`), kept: sum(narrowedList, (entry) => entry.kept), collected: sum(narrowedList, (entry) => entry.collected) }
  const evidenceStatus = results.some((item) => item.evidenceStatus !== undefined) ? runEvidence(files.flatMap((file) => file.tests), results.flatMap((item) => item.evidenceStatus?.gaps ?? []), results.some((item) => item.evidenceStatus?.required === true)) : undefined
  const [baselinesWritten, neverMatchedChecks, repeatEach] = [sum(results, (item) => item.baselinesWritten ?? 0), sum(results, (item) => item.neverMatchedChecks ?? 0), results.find((item) => item.repeatEach !== undefined)?.repeatEach]
  const result: RunResult = {
    schemaVersion: 1, runId: randomUUID(), retestVersion: first.retestVersion, complete, status: runStatus(exitCode), exitCode, durationMs: sum(results, (item) => item.durationMs),
    startedAt: results.reduce((min, item) => (item.startedAt < min ? item.startedAt : min), first.startedAt),
    finishedAt: results.reduce((max, item) => (item.finishedAt > max ? item.finishedAt : max), first.finishedAt),
    browser: browsers[0] ?? results.find((item) => item.browser !== null)?.browser ?? null, counts: countTests(files), files,
    ...(results.some((item) => item.browsers !== undefined) ? { browsers } : {}), ...(natives.length === 0 ? {} : { natives }),
    ...(firstFailure === undefined ? {} : { failure: withAlso(firstFailure, moreFailures) }), ...(narrowed === undefined ? {} : { narrowed }),
    ...(evidenceStatus === undefined ? {} : { evidenceStatus }), ...(baselinesWritten === 0 ? {} : { baselinesWritten }),
    ...(neverMatchedChecks === 0 ? {} : { neverMatchedChecks }), ...(repeatEach === undefined ? {} : { repeatEach }),
  }
  return { result, events: mergeEvents(ordered, result, skipped), warnings: ordered.flatMap((share) => share.folder.warnings.map((warning) => `${share.shown}: ${warning}`)), source: ordered.every((share) => share.folder.source === 'result.json') ? 'result.json' : 'events.jsonl' }
}

/** Copies verified share artifacts and writes the merged events and result into `store`. */
export function writeMergedRun(store: RunStore, merged: MergedRun, shares: readonly ShareFolder[]): void {
  const copied = new Set<string>()
  for (const share of shares) for (const ref of [...eventArtifactReferences(share.folder.events), ...resultArtifactReferences(share.folder.result)]) {
    if (copied.has(ref.path)) continue
    const read = readArtifactFile(share.directory, ref.path, { maxBytes: maxCopyBytes })
    if (read.ok) { store.writeArtifact(ref.path, read.bytes); copied.add(ref.path) }
  }
  for (const event of merged.events) store.appendEvent(event)
  store.writeResult(merged.result)
}

function orderShares(shares: readonly ShareFolder[]): ShareFolder[] {
  const total = shares.find((share) => share.folder.result.shard !== undefined)?.folder.result.shard?.total
  if (total === undefined) return [...shares]
  const byIndex = new Map<number, ShareFolder>()
  for (const share of shares) {
    const { shard } = share.folder.result
    if (shard === undefined) throw new RunFolderReadError(`${share.shown} is not a sharded run, so it cannot merge with shares of ${total}.`)
    if (shard.total !== total) throw new RunFolderReadError(`${share.shown} is share ${shard.current}/${shard.total}, not a share of ${total}.`)
    if (byIndex.has(shard.current)) throw new RunFolderReadError(`Share ${shard.current}/${total} was given more than once.`)
    byIndex.set(shard.current, share)
  }
  const indices = Array.from({ length: total }, (_, index) => index + 1)
  const missing = indices.filter((index) => !byIndex.has(index)).map((index) => `${index}/${total}`)
  if (missing.length > 0) throw new RunFolderReadError(`${missing.length === 1 ? 'Missing share' : 'Missing shares'} ${listWords(missing, 'and')}. Every share must report before merging.`)
  return indices.flatMap((index) => { const found = byIndex.get(index); return found === undefined ? [] : [found] })
}

function mergeFiles(shares: readonly ShareFolder[]): { files: FileResult[]; skipped: Set<string> } {
  const [byFile, passedSetups, skipped] = [new Map<string, FileResult>(), new Set<string>(), new Set<string>()]
  for (const file of shares.flatMap((share) => share.folder.result.files)) {
    const tests = file.tests.filter((test) => {
      if (test.setup !== true || test.status !== 'passed') return true
      const key = `${test.testId}\n${test.variantKey ?? ''}`
      return passedSetups.has(key) ? (skipped.add(test.attemptId), false) : (passedSetups.add(key), true)
    })
    const existing = byFile.get(file.file)
    if (existing === undefined) { byFile.set(file.file, { ...file, tests }); continue }
    const [firstFailure, ...restFailures] = [existing.failure, file.failure].filter((problem): problem is Failure => problem !== undefined)
    byFile.set(file.file, { file: file.file, collection: existing.collection === 'failed' || file.collection === 'failed' ? 'failed' : 'ok', ...(firstFailure === undefined ? {} : { failure: withAlso(firstFailure, restFailures) }), tests: [...existing.tests, ...tests] })
  }
  return { files: [...byFile.values()].sort((left, right) => (left.file < right.file ? -1 : left.file > right.file ? 1 : 0)), skipped }
}

function mergeEvents(shares: readonly ShareFolder[], result: RunResult, skipped: ReadonlySet<string>): RetestEvent[] {
  const firstStarted = shares.flatMap((share) => share.folder.events).find((event) => event.type === 'run.started')
  const { shard: _shard, ...baseOptions } = firstStarted?.options ?? { timeouts: defaultTimeouts, reporter: 'merge' }
  const stamp = { schemaVersion: 1 as const, runId: result.runId, sequence: 0, origin: 'parent' as const }, files = result.files.map((file) => file.file)
  const started: RetestEvent = firstStarted === undefined
    ? { ...stamp, time: result.startedAt, elapsedMs: 0, type: 'run.started', retestVersion: result.retestVersion, node: process.version, platform: `${process.platform}-${process.arch}`, rootDir: '', files, options: baseOptions }
    : { ...firstStarted, ...stamp, time: result.startedAt, elapsedMs: 0, files, options: baseOptions }
  const seen = new Set<string>()
  const middle = shares.flatMap((share) => share.folder.events).filter((event) => {
    if (runEvents.has(event.type) || ('attemptId' in event && typeof event.attemptId === 'string' && skipped.has(event.attemptId))) return false
    if (event.type !== 'browser.started' && event.type !== 'collection.completed') return true
    const key = event.type === 'browser.started' ? `b:${event.app ?? ''}\n${event.target?.name ?? ''}\n${event.instance ?? ''}` : `c:${event.file}`
    return seen.has(key) ? false : (seen.add(key), true)
  })
  const narrowed: RetestEvent[] = result.narrowed === undefined ? [] : [{ ...stamp, time: result.startedAt, elapsedMs: 0, type: 'run.narrowed', ...result.narrowed }]
  const finished: RetestEvent = { ...stamp, time: result.finishedAt, elapsedMs: result.durationMs, type: 'run.finished', resultFacts: { startedAt: result.startedAt, finishedAt: result.finishedAt, ...(result.browsers === undefined ? {} : { namedApps: true as const }) }, status: result.status, exitCode: result.exitCode, complete: result.complete, counts: result.counts, durationMs: result.durationMs, ...(result.failure === undefined ? {} : { failure: result.failure }), ...(result.evidenceStatus === undefined ? {} : { evidenceStatus: result.evidenceStatus }) }
  return [started, ...middle, ...narrowed, finished].map((event, sequence) => ({ ...event, runId: result.runId, sequence }))
}

const sum = <T>(items: readonly T[], valueOf: (item: T) => number): number => items.reduce((total, item) => total + valueOf(item), 0)
const uniqueBy = <T>(items: readonly T[], keyOf: (item: T) => string): T[] => [...new Map(items.map((item) => [keyOf(item), item])).values()]
