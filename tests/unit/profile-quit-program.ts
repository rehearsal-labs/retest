// A run's process caught by a quit once the temporary profile an Electron app's launch makes exists, and before the app
// starts: it prints the profile, then the line `quit` on stdin quits at once, as a second Ctrl+C does, through the
// process's exit hooks.
import { writeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createTemporaryProfile } from '../../src/driver/playwright/profiles.ts'

// Registered before anything Retest registers, so it runs first: once the parent reads it, the process is exiting.
process.on('exit', () => writeSync(1, 'exiting\n'))
process.stdin.setEncoding('utf8')
process.stdin.on('data', (text: string) => {
  if (text.split('\n').includes('quit')) process.exit(130)
})

writeSync(1, `profile ${await createTemporaryProfile(tmpdir())}\n`)
