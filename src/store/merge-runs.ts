import type { ExitCode, RetestEvent } from '../protocol/events.ts'
import type { FileResult, RunResult, TestResult } from '../protocol/result.ts'
import type { RunFolder } from './read-run-folder.ts'
import type { RunStore } from './run-store.ts'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { withAlso } from '../protocol/failures.ts'
import { diagnosticsFolder } from '../protocol/run-folder.ts'
import { evidenceFailure, runEvidence } from '../runner/evidence-status.ts'
import { runOutcome, runStatus } from '../runner/outcome.ts'
import { listWords } from '../shared/list-words.ts'
import { artifactsFolder, checkArtifact, eventArtifactReferences, readArtifactFile, referenceProblem, resultArtifactReferences } from './artifacts.ts'
import { RunFolderReadError } from './rebuild-result.ts'

export type ShareFolder = { readonly shown: string; readonly directory: string; readonly folder: RunFolder }
export type MergedRun = RunFolder & { readonly copies: readonly { readonly share: ShareFolder; readonly path: string }[] }
const severity: Record<ExitCode, number> = { 0: 0, 1: 1, 2: 2, 130: 3, 143: 4 }
const worstExit = (left: ExitCode, right: ExitCode): ExitCode => (severity[left] > severity[right] ? left : right)
const setupRank: Record<TestResult['status'], number> = { passed: 0, skipped: 1, unsteady: 2, not_run: 3, inconclusive: 4, error: 5, failed: 6 }
const runEvents: ReadonlySet<RetestEvent['type']> = new Set(['run.started', 'run.finished', 'run.outcome', 'run.narrowed'])

/** Merges the run folders of every share into one run. Refuses missing, duplicate, mismatched or unsafe shares (R4). */
export function mergeRuns(shares: readonly ShareFolder[]): MergedRun {
  const ordered = orderShares(shares)
  const results = ordered.map((share) => share.folder.result)
  const first = ordered[0].folder.result
  const { files, skipped } = mergeFiles(ordered)
  const copies = verifiedCopies(ordered, skipped)
  const browsers = [...new Map(results.flatMap((item) => item.browsers ?? (item.browser === null ? [] : [item.browser])).map((b) => [`${b.app ?? ''}\n${b.target?.name ?? ''}\n${b.executablePath}`, b])).values()]
  const evidenceStatus = results.some((item) => item.evidenceStatus !== undefined) ? runEvidence(files.flatMap((file) => file.tests), results.flatMap((item) => item.evidenceStatus?.gaps ?? []), results.some((item) => item.evidenceStatus?.required === true)) : undefined
  const stoppedBy = results.some((item) => item.exitCode === 143) ? 'SIGTERM' : results.some((item) => item.exitCode === 130) ? 'SIGINT' : undefined
  const runFailures = results.flatMap((item) => (item.failure === undefined || item.files.some((file) => isDeepStrictEqual(file.failure, item.failure)) ? [] : [item.failure]))
  const lacking = evidenceStatus === undefined ? undefined : evidenceFailure(evidenceStatus)
  const outcome = runOutcome({ stoppedBy, runFailures, outputFailures: [], ...(lacking === undefined ? {} : { evidenceFailure: lacking }), files })
  const leastExit = results.every((item) => item.complete) ? outcome.exitCode : worstExit(outcome.exitCode, 2)
  const exitCode = results.reduce((worst, item) => worstExit(worst, item.exitCode), leastExit)
  const startedAt = results.reduce((min, item) => (item.startedAt < min ? item.startedAt : min), first.startedAt)
  const finishedAt = results.reduce((max, item) => (item.finishedAt > max ? item.finishedAt : max), first.finishedAt)
  const baselinesWritten = results.reduce((total, item) => total + (item.baselinesWritten ?? 0), 0)
  const neverMatchedChecks = results.reduce((total, item) => total + (item.neverMatchedChecks ?? 0), 0)
  const narrowed = results.find((item) => item.narrowed !== undefined)?.narrowed
  const repeatEach = results.find((item) => item.repeatEach !== undefined)?.repeatEach
  const result: RunResult = {
    schemaVersion: 1, runId: randomUUID(), retestVersion: first.retestVersion, startedAt, finishedAt,
    durationMs: Math.max(Date.parse(finishedAt) - Date.parse(startedAt) || 0, ...results.map((item) => item.durationMs)),
    complete: outcome.complete && results.every((item) => item.complete) && exitCode <= 1, status: runStatus(exitCode, outcome.counts), exitCode,
    browser: browsers[0] ?? results.find((item) => item.browser !== null)?.browser ?? null, counts: outcome.counts, files,
    ...(results.some((item) => item.browsers !== undefined) ? { browsers } : {}), ...(outcome.failure === undefined ? {} : { failure: outcome.failure }),
    ...(narrowed === undefined ? {} : { narrowed }), ...(evidenceStatus === undefined ? {} : { evidenceStatus }),
    ...(baselinesWritten === 0 ? {} : { baselinesWritten }), ...(neverMatchedChecks === 0 ? {} : { neverMatchedChecks }), ...(repeatEach === undefined ? {} : { repeatEach }),
  }
  return { result, events: mergeEvents(ordered, result, skipped), warnings: ordered.flatMap((share) => share.folder.warnings.map((w) => `${share.shown}: ${w}`)), source: ordered.every((s) => s.folder.source === 'result.json') ? 'result.json' : 'events.jsonl', copies }
}

/** Copies verified share artifacts and writes the merged events and result into `store`. */
export function writeMergedRun(store: RunStore, merged: MergedRun): void {
  for (const { share, path } of merged.copies) {
    const read = readArtifactFile(share.directory, path, { maxBytes: Number.MAX_SAFE_INTEGER })
    if (!read.ok) throw new RunFolderReadError(`${share.shown} names "${path}", which the merge cannot copy. Run that share again, then merge.`)
    try {
      store.writeArtifact(path, read.bytes)
    } catch (error) {
      throw new RunFolderReadError(`Retest could not copy "${path}" from ${share.shown}. Check that you can write to the output folder.`, { cause: error })
    }
  }
  for (const event of merged.events) store.appendEvent(event)
  store.writeResult(merged.result)
}

function verifiedCopies(shares: readonly ShareFolder[], skipped: ReadonlySet<string>): { share: ShareFolder; path: string }[] {
  const copies = new Map<string, ShareFolder>()
  for (const share of shares) for (const ref of [...eventArtifactReferences(share.folder.events), ...resultArtifactReferences(share.folder.result)]) {
    if (ref.attemptId !== undefined && skipped.has(ref.attemptId)) continue
    const allowed = ref.path.startsWith(`${artifactsFolder}/`) || ref.path.startsWith(`${diagnosticsFolder}/`)
    const checked = allowed && referenceProblem(ref.path) === undefined ? checkArtifact(share.directory, ref.path, { maxBytes: Number.MAX_SAFE_INTEGER }) : undefined
    if (checked === undefined || (!checked.ok && checked.reason !== 'missing')) {
      throw new RunFolderReadError(`${share.shown} names "${ref.path}", which the merge cannot copy. Run that share again, then merge.`)
    }
    if (checked.ok && !copies.has(ref.path)) copies.set(ref.path, share)
  }
  return [...copies.entries()].map(([path, share]) => ({ share, path }))
}

function orderShares(shares: readonly ShareFolder[]): [ShareFolder, ...ShareFolder[]] {
  const first = shares[0]
  if (first === undefined) throw new RunFolderReadError('Name at least one run folder to merge.')
  const byIndex = new Map<number, ShareFolder>()
  const total = first.folder.result.shard?.total ?? 0
  let anchor: ShareFolder | undefined
  for (const share of shares) {
    const { shard, complete } = share.folder.result
    if (shard === undefined) throw new RunFolderReadError(`${share.shown} is not a share folder. Pass folders created with retest run --shard.`)
    if (shard.total !== total) throw new RunFolderReadError(`${first.shown} is a share of ${total}, and ${share.shown} is share ${shard.current}/${shard.total}. Merge the shares of one run only.`)
    if (shard.current > total) throw new RunFolderReadError(`${share.shown} names share ${shard.current} of ${total}. Merge only shares from 1 to ${total}.`)
    if (byIndex.has(shard.current)) throw new RunFolderReadError(`Share ${shard.current}/${total} was given twice: ${byIndex.get(shard.current)?.shown} and ${share.shown}.`)
    if (shard.fingerprint === undefined && (complete || share.folder.result.exitCode <= 1)) throw new RunFolderReadError(`${share.shown} has no selection fingerprint, so Retest cannot verify it belongs to this run.`)
    if (shard.fingerprint !== undefined && anchor !== undefined && shard.fingerprint !== anchor.folder.result.shard?.fingerprint) {
      throw new RunFolderReadError(`${anchor.shown} and ${share.shown} ran different test selections. Run every share with the same files and filters.`)
    }
    if (shard.fingerprint !== undefined) anchor ??= share
    byIndex.set(shard.current, share)
  }
  const indices = Array.from({ length: total }, (_, index) => index + 1)
  const missing = indices.filter((index) => !byIndex.has(index)).map((index) => `${index}/${total}`)
  if (missing.length > 0) throw new RunFolderReadError(missing.length === 1 ? `Share ${missing[0]} is missing. Run it, or name its folder.` : `Shares ${listWords(missing, 'and')} are missing. Run them, or name their folders.`)
  const [head, ...tail] = indices.flatMap((index) => byIndex.get(index) ?? [])
  return [head ?? first, ...tail]
}

function mergeFiles(shares: readonly ShareFolder[]): { files: FileResult[]; skipped: Set<string> } {
  const byFile = new Map<string, FileResult>()
  const setups = new Map<string, { file: FileResult; index: number; test: TestResult; share: ShareFolder }>()
  const seen = new Map<string, string>()
  const skipped = new Set<string>()
  for (const share of shares) for (const file of share.folder.result.files) {
    const target = byFile.get(file.file) ?? { file: file.file, collection: 'ok', tests: [] }
    byFile.set(file.file, target)
    if (file.collection === 'failed') target.collection = 'failed'
    if (file.failure !== undefined) target.failure = target.failure === undefined ? file.failure : withAlso(target.failure, [file.failure])
    for (const test of file.tests) {
      const key = `${test.testId}\n${test.variantKey ?? ''}\n${test.repeat ?? ''}`
      if (test.setup !== true) {
        if (seen.has(key)) throw new RunFolderReadError(`"${test.testId}" appears in both ${seen.get(key)} and ${share.shown}. Check that each folder holds a different share.`)
        seen.set(key, share.shown)
        target.tests.push(test)
        continue
      }
      const prior = setups.get(key)
      if (prior === undefined) setups.set(key, { file: target, index: target.tests.push(test) - 1, test, share })
      else if (setupRank[test.status] > setupRank[prior.test.status]) {
        for (const id of attemptIds(prior.share, prior.test)) skipped.add(id)
        prior.file.tests[prior.index] = prior.test = test
        prior.share = share
      } else for (const id of attemptIds(share, test)) skipped.add(id)
    }
  }
  return { files: [...byFile.values()].sort((left, right) => (left.file < right.file ? -1 : left.file > right.file ? 1 : 0)), skipped }
}

// Each attempt of a setup in one share, its retries among them, so a copy the merge drops leaves none of its events.
function attemptIds(share: ShareFolder, test: TestResult): string[] {
  const retries = share.folder.events.flatMap((event) => (event.type === 'test.started' && event.retry !== undefined && event.testId === test.testId && event.variantKey === test.variantKey ? [event.attemptId] : []))
  return test.attemptId === '' ? retries : [test.attemptId, ...retries]
}

function mergeEvents(shares: readonly ShareFolder[], result: RunResult, skipped: ReadonlySet<string>): RetestEvent[] {
  const all = shares.flatMap((share) => share.folder.events)
  const firstStarted = all.find((event) => event.type === 'run.started')
  if (firstStarted === undefined) throw new RunFolderReadError('None of the share folders records the start of its run. Run the shares again, then merge.')
  const { shard: _shard, ...baseOptions } = firstStarted.options
  const stamp = { schemaVersion: 1 as const, runId: result.runId, sequence: 0, origin: 'parent' as const }
  const started: RetestEvent = { ...firstStarted, ...stamp, time: result.startedAt, elapsedMs: 0, files: result.files.map((file) => file.file), options: baseOptions }
  const collections = new Map<string, Extract<RetestEvent, { type: 'collection.completed' }>>()
  for (const event of all) if (event.type === 'collection.completed') {
    const prior = collections.get(event.file)
    if (prior === undefined || (prior.tests.some((t) => t.setupFor !== undefined) && event.tests.every((t) => t.setupFor === undefined)) || event.tests.length > prior.tests.length) collections.set(event.file, event)
  }
  const seen = new Set<string>()
  const middle = all.flatMap((event): RetestEvent[] => {
    if (runEvents.has(event.type) || ('attemptId' in event && typeof event.attemptId === 'string' && skipped.has(event.attemptId))) return []
    if (event.type !== 'browser.started' && event.type !== 'collection.completed') return [event]
    const key = event.type === 'browser.started' ? `b:${event.app ?? ''}\n${event.target?.name ?? ''}\n${event.instance ?? ''}` : `c:${event.file}`
    if (seen.has(key)) return []
    seen.add(key)
    return [event.type === 'collection.completed' ? (collections.get(event.file) ?? event) : event]
  })
  const narrowed: RetestEvent[] = result.narrowed === undefined ? [] : [{ ...stamp, time: result.startedAt, elapsedMs: 0, type: 'run.narrowed', ...result.narrowed }]
  const end = { ...stamp, time: result.finishedAt, elapsedMs: result.durationMs, status: result.status, exitCode: result.exitCode, complete: result.complete, ...(result.failure === undefined ? {} : { failure: result.failure }) }
  const resultFacts = { startedAt: result.startedAt, finishedAt: result.finishedAt, ...(result.browsers === undefined ? {} : { namedApps: true as const }) }
  const finished: RetestEvent = { ...end, type: 'run.finished', resultFacts, counts: result.counts, durationMs: result.durationMs, ...(result.evidenceStatus === undefined ? {} : { evidenceStatus: result.evidenceStatus }) }
  return [started, ...middle, ...narrowed, finished, { ...end, type: 'run.outcome' as const }].map((event, sequence) => ({ ...event, runId: result.runId, sequence }))
}
