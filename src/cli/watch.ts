import type { RecordingSettings } from '../config/read-recording.ts'
import type { RecordingConfig } from '../config/types.ts'
import type { ExitCode } from '../protocol/events.ts'
import type { RunOptions, Selection } from '../runner/contract.ts'
import type { CliDependencies } from './command.ts'
import { watch as fsWatch } from 'node:fs'
import { resolve } from 'node:path'
import { errorMessage } from '../protocol/failures.ts'
import { defaultRunFolder } from '../protocol/run-folder.ts'
import { interruptedExitCode } from '../runner/outcome.ts'
import { playwrightSpecSuffixes, testFileSuffix } from '../shared/test-files.ts'
import { CliError } from './errors.ts'
import { statIfPresent } from './file-system.ts'

export const recordModes = ['off', 'on', 'on-failure'] as const

/** Turns `--record <when>` into a `RecordingConfig` that overrides the config for one run. */
export function recordingOverride(mode: string | undefined, configured: RecordingSettings | undefined): RecordingConfig | undefined {
  if (mode === undefined) return undefined
  const native = configured === undefined ? {} : { nativeWithholding: configured.nativeWithholding }
  if (mode === 'off') return { ...native, record: false }
  const kept = configured === undefined ? {} : { ...native, fps: configured.fps, size: configured.size, required: configured.required }
  return { ...kept, record: true, keep: mode === 'on-failure' ? 'failures' : 'all' }
}

export type WatchablePlan = { readonly options: RunOptions; readonly runFolder: string }
export type WatchInput = NodeJS.ReadableStream & { readonly isTTY?: boolean; setRawMode?: (mode: boolean) => unknown }
export type WatchHandle = { close(): void; on(event: 'error', listener: (error: Error) => void): unknown }
export type WatchDirectory = (path: string, options: { recursive: true }, listener: (event: string, filename: string | Buffer | null) => void) => WatchHandle

export type WatchRunRequest<Plan extends WatchablePlan> = {
  readonly plan: Plan
  readonly dependencies: Pick<CliDependencies, 'cwd' | 'stderr' | 'signal'>
  readonly execute: (plan: Plan) => Promise<ExitCode>
  readonly input?: WatchInput
  readonly watch?: WatchDirectory
  readonly debounceMs?: number
  readonly now?: () => number
  readonly onInterrupt?: () => void
}

type ChosenTests = { readonly files: string[]; readonly selection?: Selection }

/**
 * Runs the chosen tests, then watches the project recursively and runs again on changes: a changed test file runs
 * itself and becomes the last chosen tests; any other file runs the last chosen tests again.
 */
export async function watchRun<Plan extends WatchablePlan>(request: WatchRunRequest<Plan>): Promise<ExitCode> {
  const { plan, dependencies, execute, debounceMs = 100 } = request
  const { cwd, stderr, signal } = dependencies
  const now = request.now ?? Date.now
  const input = request.input ?? process.stdin
  const watchDirectory = request.watch ?? fsWatch
  const onInterrupt = request.onInterrupt ?? (() => { process.emit('SIGINT') })
  const { selection: initialSelection, ...baseOptions } = plan.options
  const initialFiles = plan.options.files
  const playwright = plan.options.playwright === true
  let chosen: ChosenTests = initialSelection === undefined ? { files: initialFiles } : { files: initialFiles, selection: initialSelection }

  const stopController = new AbortController()
  const runSignal = AbortSignal.any([signal, stopController.signal])
  let quit = false
  let running = false
  let watcherError: unknown
  let queued: string[] | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let wake: (() => void) | undefined
  const pending = new Set<string>()
  const stopped = (): boolean => quit || signal.aborted || watcherError !== undefined
  const notify = (): void => { const done = wake; wake = undefined; done?.() }

  const flush = (): void => {
    timer = undefined
    if (stopped()) return
    const changed = [...pending].filter((path) => statIfPresent(resolve(cwd, path))?.isFile() === true)
    pending.clear()
    if (changed.length === 0) return
    queued = queued === undefined ? changed : [...new Set([...queued, ...changed])]
    if (!running) notify()
  }

  const onChange = (_event: string, filename: string | Buffer | null): void => {
    if (stopped() || filename === null) return
    const relative = normalizeChanged(typeof filename === 'string' ? filename : filename.toString('utf8'))
    if (relative === undefined) return
    pending.add(relative)
    if (timer !== undefined) clearTimeout(timer)
    timer = setTimeout(flush, debounceMs)
  }

  const onData = (chunk: string | Buffer): void => {
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    if (text.includes('\u0003')) { onInterrupt(); notify() }
    else if (text.includes('q') || text.includes('Q')) { quit = true; stopController.abort('SIGINT'); notify() }
  }

  signal.addEventListener('abort', notify, { once: true })
  const raw = input.isTTY === true && typeof input.setRawMode === 'function'
  if (raw) input.setRawMode?.(true)
  input.on('data', onData)

  let watcher: WatchHandle | undefined
  let lastTime = now()
  let runs = 0
  try {
    try { watcher = watchDirectory(cwd, { recursive: true }, onChange) }
    catch (error) { throw watchFailed(cwd, error) }
    watcher.on('error', (error: Error) => { watcherError = error; notify() })

    while (!stopped()) {
      const files = chosen.files.filter((file) => statIfPresent(resolve(cwd, file))?.isFile() === true)
      if (files.length > 0) {
        if (runs > 0) lastTime = Math.max(now(), lastTime + 1)
        const runFolder = runs === 0 ? plan.runFolder : defaultRunFolder(new Date(lastTime))
        const outputDir = runs === 0 ? plan.options.outputDir : resolve(cwd, runFolder)
        const selection = narrowSelection(chosen.selection, files)
        const nextOptions: RunOptions = { ...baseOptions, files, outputDir, signal: runSignal, ...(selection === undefined ? {} : { selection }) }
        runs++
        running = true
        try { await execute({ ...plan, options: nextOptions, runFolder }) } finally { running = false }
      }
      if (stopped()) break
      if (queued === undefined) {
        stderr.write('Watching for changes. Press q or Ctrl+C to stop.\n')
        await new Promise<void>((resolveWait) => { wake = resolveWait })
      }
      if (stopped()) break
      const changed = queued
      queued = undefined
      if (changed === undefined || changed.length === 0) continue
      chosen = chooseNext(changed, chosen, initialSelection, playwright, initialFiles)
      stderr.write(`Changed ${changed.length === 1 ? (changed[0] ?? 'a file') : `${changed.length} files`}. Running again.\n`)
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    watcher?.close()
    input.off('data', onData)
    if (raw) input.setRawMode?.(false)
    input.pause()
    signal.removeEventListener('abort', notify)
  }

  if (watcherError !== undefined) throw watchFailed(cwd, watcherError)
  return signal.aborted ? interruptedExitCode(signal) : 0
}

function watchFailed(cwd: string, error: unknown): CliError {
  return new CliError(`Could not watch ${cwd}: ${errorMessage(error)}. Run without --watch, or check folder permissions.`)
}

function normalizeChanged(filename: string): string | undefined {
  const posix = filename.replaceAll('\\', '/').replace(/^\.\//, '')
  if (posix === '') return undefined
  return posix.split('/').some((part) => part === '' || part === 'node_modules' || part.startsWith('.')) ? undefined : posix
}

function chooseNext(changed: readonly string[], current: ChosenTests, initialSelection: Selection | undefined, playwright: boolean, initialFiles: readonly string[]): ChosenTests {
  const suffixes = playwright ? playwrightSpecSuffixes : [testFileSuffix]
  const changedTests = changed.filter((path) => suffixes.some((suffix) => path.endsWith(suffix)) || (playwright && initialFiles.includes(path))).sort()
  if (changedTests.length === 0 || changedTests.length < changed.length) return current
  const selection = narrowSelection(initialSelection, changedTests, true)
  return selection === undefined ? { files: changedTests } : { files: changedTests, selection }
}

function narrowSelection(selection: Selection | undefined, files: readonly string[], dropLastFailed = false): Selection | undefined {
  if (selection === undefined) return undefined
  const locations = selection.locations?.filter((location) => files.includes(location.file))
  const narrowed: Selection = {
    ...(selection.grep === undefined ? {} : { grep: selection.grep }),
    ...(selection.tags === undefined ? {} : { tags: selection.tags }),
    ...(selection.targets === undefined ? {} : { targets: selection.targets }),
    ...(!dropLastFailed && selection.lastFailed !== undefined ? { lastFailed: selection.lastFailed } : {}),
    ...(locations === undefined || locations.length === 0 ? {} : { locations }),
  }
  return Object.keys(narrowed).length === 0 ? undefined : narrowed
}
