import { spawn } from 'node:child_process'
import { Socket } from 'node:net'

// Lane B7, a browser Retest can no longer end. A browser Playwright starts ends with the pipe it is driven over when the
// process that started it is killed outright, on every engine and system but one measured: Chrome on macOS, with a page
// open, keeps running with its helpers (tests/integration/driver-playwright-runtime-launch.test.ts). A process killed
// outright runs no exit handler, so on macOS and Linux a small watcher of the browser's process group stands beside it:
// a Node process of its own group, holding the read end of a pipe whose write end only Retest holds. When Retest is
// gone, however it went, the pipe ends and the watcher ends the browser's process group, then itself. Retest stops the
// watcher when it closes the browser or loses it, so the watcher never signals a group that has gone. On Windows the
// runner's job ends the browser with the runner, and no watcher is started.

// The watcher's own program: it waits for its input to end, then ends the group it was given and exits.
const watcherSource = String.raw`
const group = Number(process.argv[1])
const end = () => {
  try { process.kill(-group, 'SIGKILL') } catch {}
  process.exit(0)
}
process.stdin.on('end', end)
process.stdin.on('error', end)
process.stdin.resume()
`

/** A watcher of a browser's process group, standing while Retest runs. */
export type GroupWatcher = { stop(): void }

/**
 * Starts the watcher of the process group `group` leads, on macOS and Linux; on Windows, where the runner's job ends the
 * browser with the runner, a watcher that does nothing. The watcher keeps nothing of this process running.
 */
export function watchGroup(group: number): GroupWatcher {
  if (process.platform === 'win32') return { stop: () => undefined }
  const watcher = spawn(process.execPath, ['-e', watcherSource, String(group)], { detached: true, stdio: ['pipe', 'ignore', 'ignore'], env: {} })
  watcher.on('error', () => undefined)
  watcher.unref()
  const input = watcher.stdin
  if (input instanceof Socket) input.unref()
  input?.on('error', () => undefined)
  let stopped = false
  return {
    stop: () => {
      if (stopped) return
      stopped = true
      watcher.kill('SIGKILL')
    },
  }
}
