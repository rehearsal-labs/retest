import type { ExitCode } from '../protocol/events.ts'
import type { RunOptions } from '../runner/contract.ts'
import type { CliDependencies } from './command.ts'
import { watch as fsWatch } from 'node:fs'
import { resolve } from 'node:path'
import { errorMessage } from '../protocol/failures.ts'
import { defaultRunFolder } from '../protocol/run-folder.ts'
import { baselineFolder } from '../protocol/screenshot.ts'
import { interruptedExitCode } from '../runner/outcome.ts'
import { errorCode } from '../shared/error-code.ts'
import { relativePosixPath } from '../shared/posix-path.ts'
import { isSkippedFolder } from '../shared/test-files.ts'
import { CliError } from './errors.ts'
import { statIfPresent } from './file-system.ts'

export type WatchablePlan = { readonly options: RunOptions; readonly runFolder: string }
type WatchHandle = { close(): void; on(event: 'error', listener: (error: Error) => void): unknown }

export type WatchRunRequest<Plan extends WatchablePlan> = {
  readonly plan: Plan
  readonly dependencies: Pick<CliDependencies, 'cwd' | 'stderr' | 'signal'>
  readonly execute: (plan: Plan) => Promise<ExitCode>
  readonly input?: NodeJS.ReadableStream & { readonly isTTY?: boolean; setRawMode?: (mode: boolean) => unknown }
  readonly watch?: (path: string, options: { recursive: true }, listener: (event: string, filename: string | Buffer | null) => void) => WatchHandle
  readonly debounceMs?: number
  readonly onInterrupt?: () => void
}

/** Runs the chosen tests, then watches the project recursively and runs the same chosen tests again on each change. */
export async function watchRun<Plan extends WatchablePlan>(request: WatchRunRequest<Plan>): Promise<ExitCode> {
  const { plan, dependencies, execute, debounceMs = 100 } = request
  const { cwd, stderr, signal } = dependencies
  const input = request.input ?? process.stdin
  const watchDirectory = request.watch ?? fsWatch
  const onInterrupt = request.onInterrupt ?? (() => { process.emit('SIGINT') })
  const waitingLine = input.isTTY === true ? 'Watching for changes. Press q or Ctrl+C to stop.\n' : 'Watching for changes. Stop with Ctrl+C.\n'
  const configPath = plan.options.apps.kind === 'config' ? relativePosixPath(cwd, plan.options.apps.config.file) : undefined

  const stopController = new AbortController()
  const runSignal = AbortSignal.any([signal, stopController.signal])
  let quit = false
  let running = false
  let runs = 0
  let runStart = 0
  let runEnd = 0
  let lastExitCode: ExitCode = 0
  let watcherError: unknown
  let queued: string[] | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let wake: (() => void) | undefined
  const pending = new Set<string>()
  const ownFolders = new Set<string>()
  const ignoredPaths = new Set<string>()
  let previousDuringRun = new Set<string>()
  let currentDuringRun = new Set<string>()

  const stopped = (): boolean => quit || signal.aborted || watcherError !== undefined
  const notify = (): void => { const done = wake; wake = undefined; done?.() }
  const ownFolder = (path: string): boolean => [...ownFolders].some((folder) => path === folder || path.startsWith(`${folder}/`))
  const existingFiles = (): string[] => plan.options.files.filter((file) => statIfPresent(resolve(cwd, file))?.isFile() === true)

  const flush = (): void => {
    timer = undefined
    if (stopped()) return
    const changed = [...pending].filter((path) => {
      if (ignoredPaths.has(path) || ownFolder(path)) return false
      const stats = statIfPresent(resolve(cwd, path))
      if (stats?.isFile() !== true) return false
      if (!running && runs > 0 && stats.mtimeMs >= runStart && stats.mtimeMs <= runEnd + 1) currentDuringRun.add(path)
      return true
    })
    pending.clear()
    if (changed.length === 0) return
    queued = queued === undefined ? changed : [...new Set([...queued, ...changed])]
    if (!running) notify()
  }

  const onChange = (_event: string, filename: string | Buffer | null): void => {
    if (stopped() || filename === null) return
    const relative = normalizeChanged(typeof filename === 'string' ? filename : filename.toString('utf8'))
    if (relative === undefined || ignoredPaths.has(relative) || ownFolder(relative)) return
    if (running) currentDuringRun.add(relative)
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
  try {
    try { watcher = watchDirectory(cwd, { recursive: true }, onChange) }
    catch (error) { throw watchFailed(cwd, error) }
    watcher.on('error', (error: Error) => { watcherError = error; notify() })

    let shouldRun = true
    let waiting = false
    while (!stopped()) {
      if (shouldRun) {
        shouldRun = false
        waiting = false
        if (timer !== undefined) { clearTimeout(timer); timer = undefined }
        pending.clear()
        if (runs > 0) { previousDuringRun = currentDuringRun; currentDuringRun = new Set() }
        const runFolder = runs === 0 ? plan.runFolder : defaultRunFolder(new Date())
        const outputDir = runs === 0 ? plan.options.outputDir : resolve(cwd, runFolder)
        const folder = relativePosixPath(cwd, outputDir)
        if (folder !== '' && !folder.startsWith('.')) ownFolders.add(folder)
        runs++
        runStart = Date.now()
        running = true
        try {
          lastExitCode = await execute({ ...plan, options: { ...plan.options, files: existingFiles(), outputDir, signal: runSignal }, runFolder })
        } finally {
          running = false
          runEnd = Date.now()
        }
        if (stopped()) break
      }
      if (queued === undefined) {
        if (!waiting) { stderr.write(waitingLine); waiting = true }
        await new Promise<void>((resolveWait) => { wake = resolveWait })
        if (stopped()) break
      }
      const batch = queued
      queued = undefined
      if (batch === undefined) continue
      const trigger = batch.filter((path) => {
        if (ignoredPaths.has(path)) return false
        if (!previousDuringRun.has(path) || !currentDuringRun.has(path)) return true
        ignoredPaths.add(path)
        stderr.write(`${path} changes during every run, so watch ignores it now.\n`)
        return false
      })
      if (trigger.length === 0) continue
      if (configPath !== undefined && trigger.includes(configPath)) {
        stderr.write(`${configPath} changed. Press Ctrl+C, then run retest run --watch again to use the new config.\n`)
        continue
      }
      if (existingFiles().length === 0) {
        stderr.write('No chosen test file exists now, so nothing ran.\n')
        continue
      }
      const what = trigger.length === 1 ? (trigger[0] ?? 'a file') : `${trigger.length} files`
      stderr.write(`Changed ${what}. Running the chosen tests again.\n`)
      shouldRun = true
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
  return signal.aborted ? interruptedExitCode(signal) : lastExitCode
}

function watchFailed(cwd: string, error: unknown): CliError {
  const code = errorCode(error)
  if (code === 'ENOSPC' || code === 'EMFILE') return new CliError(`Could not watch ${cwd}: the system reached its limit on watched folders (${code}). Raise the limit, or run without --watch.`)
  return new CliError(`Could not watch ${cwd}: ${errorMessage(error)}. Run without --watch, or check folder permissions.`)
}

function normalizeChanged(filename: string): string | undefined {
  const posix = filename.replaceAll('\\', '/').replace(/^\.\//, '')
  if (posix === '') return undefined
  return posix.split('/').some((part) => part === '' || isSkippedFolder(part) || part === baselineFolder) ? undefined : posix
}
