import type { SpawnOptions } from 'node:child_process'
import childProcess from 'node:child_process'

// On Windows Playwright starts a browser attached to the run's console (playwright-core 1.65.1, `launchProcess`, with
// `detached: process.platform !== "win32"`), so the Ctrl+C that stops a run reaches the browser too, and Firefox ends at
// once (exit code 3221225786, STATUS_CONTROL_C_EXIT) before the run has ended its capture (diagnostics-engines on
// Windows). Retest's own launcher started it detached. Playwright reads `spawn` from the child_process module each time
// it starts a browser, so for one launch that read gives a spawn that starts the browser detached: on Windows a process
// with no console and a process group of its own, still in the runner's job. Retest's own code imports `spawn` by name
// and is not touched. Elsewhere Playwright detaches the browser already.

/**
 * Runs `launch`, which makes Playwright start one browser, so that on Windows the browser starts with no console. The
 * module's own `spawn` is back as soon as the browser's spawn was made, or `launch` settled.
 *
 * @example const server = await withoutConsole(() => type.launchServer(options))
 */
export async function withoutConsole<T>(launch: () => Promise<T>, platform: NodeJS.Platform = process.platform): Promise<T> {
  if (platform !== 'win32') return launch()
  const system = childProcess.spawn
  const restore = (): void => {
    if (childProcess.spawn !== system) Object.defineProperty(childProcess, 'spawn', { value: system, configurable: true, writable: true })
  }
  Object.defineProperty(childProcess, 'spawn', {
    value: (command: string, args: readonly string[], options: SpawnOptions) => {
      restore()
      return system(command, args, { ...options, detached: true })
    },
    configurable: true,
    writable: true,
  })
  try {
    return await launch()
  } finally {
    restore()
  }
}
