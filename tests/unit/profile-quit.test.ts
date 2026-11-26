import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readdirSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { tempFolder } from '../support/temp-folder.ts'

// An Electron app's launch makes a temporary profile before it starts the app; a quit in between leaves none behind.

const program = fileURLToPath(new URL('./profile-quit-program.ts', import.meta.url))

// The program runs with `folder` as its temporary folder, where its profiles go: Node's tmpdir() reads TMPDIR on macOS
// and Linux and TEMP and TMP on Windows.
function startProgram(folder: string): ChildProcessWithoutNullStreams {
  const env = { ...process.env, TMPDIR: folder, TEMP: folder, TMP: folder }
  return spawn(process.execPath, ['--conditions=retest-source', program], { env, stdio: 'pipe' })
}

function profilesIn(folder: string): string[] {
  return readdirSync(folder).filter((name) => name.startsWith('retest-profile-'))
}

// Reads the program's output as it comes, without ending it: the program writes a line from its exit hooks too.
function linesOf(child: ChildProcessWithoutNullStreams): (wanted: string) => Promise<void> {
  let stdout = ''
  let stderr = ''
  const waiting = new Set<() => void>()
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    stdout += chunk
    for (const wake of [...waiting]) wake()
  })
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk })
  child.on('exit', () => { for (const wake of [...waiting]) wake() })
  return (wanted) => new Promise((resolve, reject) => {
    const look = (): void => {
      if (stdout.split('\n').some((line) => line === wanted || line.startsWith(`${wanted} `))) {
        waiting.delete(look)
        resolve()
      } else if (child.exitCode !== null || child.signalCode !== null) {
        waiting.delete(look)
        reject(new Error(`the program ended before it printed ${wanted}: ${stdout}${stderr}`))
      }
    }
    waiting.add(look)
    look()
  })
}

test("a quit after an Electron app's profile is made and before the app starts leaves no profile", async () => {
  const folder = tempFolder('retest-profile-quit-')
  const child = startProgram(folder)
  const exited = once(child, 'exit')
  const printed = linesOf(child)
  await printed('profile')
  assert.equal(profilesIn(folder).length, 1, 'the profile is there while its launch goes on')
  child.stdin.write('quit\n')
  assert.deepEqual(await exited, [130, null])
  assert.deepEqual(profilesIn(folder), [], 'the exit hooks removed the profile no app had been started on')
})
