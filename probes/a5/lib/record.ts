import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createRequire } from 'node:module'

// One probe's measurements on one system and one engine. Every cell is written to disk as soon as it is set, so a
// probe that hangs or is killed still leaves what it measured.

export type Cell = string | number | boolean | null

export const systemName = process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : 'linux'

const require = createRequire(import.meta.url)
export const playwrightVersion: string = require('playwright/package.json').version

export class Recorder {
  readonly probe: string
  readonly engine: string
  readonly cells: Record<string, Cell> = {}
  readonly details: Record<string, unknown> = {}
  browserVersion = ''
  readonly #file: string

  constructor(probe: string, engine: string) {
    this.probe = probe
    this.engine = engine
    const folder = process.env.PROBE_RESULTS ?? join(process.cwd(), 'results')
    mkdirSync(folder, { recursive: true })
    this.#file = join(folder, `${probe}-${systemName}-${engine}.json`)
    this.#write()
  }

  set(key: string, value: Cell, detail?: unknown): void {
    this.cells[key] = value
    if (detail !== undefined) this.details[key] = detail
    process.stdout.write(`[${this.probe} ${systemName} ${this.engine}] ${key} = ${String(value)}\n`)
    this.#write()
  }

  #write(): void {
    const body = {
      probe: this.probe,
      system: systemName,
      engine: this.engine,
      playwright: playwrightVersion,
      browserVersion: this.browserVersion,
      node: process.version,
      cells: this.cells,
      details: this.details,
    }
    writeFileSync(this.#file, JSON.stringify(body, null, 2))
  }
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** The first line of an error's message, cut to a readable length. */
export function firstLine(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error)
  const line = text.split('\n').find((part) => part.trim() !== '') ?? text
  return line.trim().slice(0, 240)
}

export type Settled<T> = { state: 'done'; value: T } | { state: 'failed'; error: string } | { state: 'hung' }

/** Waits at most `ms` for a promise, and says whether it resolved, failed or was still waiting. */
export async function within<T>(ms: number, promise: Promise<T>): Promise<Settled<T>> {
  let timer: NodeJS.Timeout | undefined
  const hung = new Promise<Settled<T>>((resolve) => {
    timer = setTimeout(() => resolve({ state: 'hung' }), ms)
  })
  const settled = promise.then(
    (value): Settled<T> => ({ state: 'done', value }),
    (error: unknown): Settled<T> => ({ state: 'failed', error: firstLine(error) }),
  )
  try {
    return await Promise.race([settled, hung])
  } finally {
    clearTimeout(timer)
  }
}

export function describe<T>(settled: Settled<T>, show: (value: T) => string = (value) => String(value)): string {
  if (settled.state === 'done') return show(settled.value)
  if (settled.state === 'failed') return `error: ${settled.error}`
  return 'hung'
}

/** Stops a probe that runs past its time, after its cells are already on disk. */
export function watchdog(minutes: number): void {
  setTimeout(() => {
    process.stdout.write(`watchdog: ${minutes} minutes passed, stopping\n`)
    process.exit(3)
  }, minutes * 60_000).unref()
}

export function pathOf(url: string): string {
  try {
    const parsed = new URL(url)
    return `${parsed.pathname}${parsed.search}`
  } catch {
    return url
  }
}
