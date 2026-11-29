// Finds and kills the browser's processes from outside Playwright, the way a crash or a killed browser happens to a run.
// Every browser this probe starts lives under PLAYWRIGHT_BROWSERS_PATH, and the cases of a job run one at a time, so a
// process whose command line holds that path belongs to the case that is running.

import type { Engine } from './types.ts'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const run = promisify(execFile)

export type ProcessRow = { readonly pid: number; readonly ppid: number; readonly command: string }

export async function listProcesses(): Promise<ProcessRow[]> {
  if (process.platform === 'win32') {
    const script = 'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress'
    const { stdout } = await run('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], { maxBuffer: 64 * 1024 * 1024 })
    const parsed: unknown = JSON.parse(stdout)
    const rows = Array.isArray(parsed) ? parsed : [parsed]
    return rows.map((row: { ProcessId: number; ParentProcessId: number; CommandLine: string | null }) => ({
      pid: row.ProcessId,
      ppid: row.ParentProcessId,
      command: row.CommandLine ?? '',
    }))
  }
  const { stdout } = await run('ps', ['-A', '-ww', '-o', 'pid=,ppid=,command='], { maxBuffer: 64 * 1024 * 1024 })
  const rows: ProcessRow[] = []
  for (const line of stdout.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line)
    if (match) rows.push({ pid: Number(match[1]), ppid: Number(match[2]), command: match[3] ?? '' })
  }
  return rows
}

function normalize(text: string): string {
  return process.platform === 'win32' ? text.replaceAll('\\', '/').toLowerCase() : text
}

/** Every process started from the browsers Playwright installed for this job, except this probe's own processes. */
export function browserProcesses(rows: readonly ProcessRow[]): ProcessRow[] {
  const browsersPath = process.env.PLAYWRIGHT_BROWSERS_PATH
  if (!browsersPath) throw new Error('PLAYWRIGHT_BROWSERS_PATH must name the folder the browsers were installed in')
  const wanted = normalize(browsersPath)
  return rows.filter((row) => row.pid !== process.pid && normalize(row.command).includes(wanted))
}

/** The processes that hold a page: Chromium's renderers, Firefox's content processes, WebKit's web processes. */
export function pageProcesses(engine: Engine, rows: readonly ProcessRow[]): ProcessRow[] {
  const browser = browserProcesses(rows)
  if (engine === 'chromium') return browser.filter((row) => row.command.includes('--type=renderer') && !row.command.includes('--extension-process'))
  if (engine === 'webkit') return browser.filter((row) => /WebKitWebProcess|WPEWebProcess|com\.apple\.WebKit\.WebContent/i.test(row.command))
  // Firefox runs pages in processes started with -contentproc; on macOS they are its plugin-container program.
  const content = browser.filter((row) => row.command.includes('-contentproc') || row.command.includes('plugin-container'))
  const tabs = content.filter((row) => lastToken(row.command) === 'tab' || row.command.includes('-isForBrowser'))
  if (tabs.length > 0) return tabs
  return content.filter((row) => !['socket', 'rdd', 'gpu', 'utility', 'forkserver'].includes(lastToken(row.command)))
}

function lastToken(command: string): string {
  const tokens = command.trim().split(/\s+/)
  return tokens[tokens.length - 1] ?? ''
}

/** A short line naming a process, for the record: its program and the flags that say what it is. */
export function describeProcess(row: ProcessRow): string {
  const command = row.command.replaceAll('\\', '/')
  const program = /([^/]+?)(?:\.exe)?(?:"|\s|$)/.exec(command.split(/\s+-/)[0] ?? command)?.[1] ?? 'unknown'
  const type = /--type=([a-z-]+)/.exec(command)?.[1] ?? (command.includes('-contentproc') || command.includes('plugin-container') ? `contentproc ${lastToken(command)}` : 'main')
  return `${row.pid} ${program} (${type})`
}

/** Kills each process at once. Returns what it killed, and why a kill failed. */
export function killNow(rows: readonly ProcessRow[]): string[] {
  const done: string[] = []
  for (const row of rows) {
    try {
      process.kill(row.pid, 'SIGKILL')
      done.push(`killed ${describeProcess(row)}`)
    } catch (error) {
      done.push(`could not kill ${describeProcess(row)}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return done
}
