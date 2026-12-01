import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { unixOnly } from '../support/platform-skip.ts'

// The asynchronous reading of the process table that browsers' and app servers' ownership asks: awaited in a process
// that holds nothing else open, it still completes, since the reading holds the process open until it answers.

test('an awaited asynchronous reading of the process table completes in a standalone process with no other live handle', { skip: unixOnly('this reading is ps, which Windows does not have; process-supervisor.test.ts makes the same promise of a job reading') }, async () => {
  const module = new URL('../../src/shared/process-ownership.ts', import.meta.url).href
  const source = `import { readProcessTableAsync } from ${JSON.stringify(module)}; const entries = await readProcessTableAsync(); process.stdout.write(String(entries.length > 0))`
  const result = await promisify(execFile)(process.execPath, ['--conditions=retest-source', '--input-type=module', '-e', source])
  assert.equal(result.stdout, 'true')
  assert.equal(result.stderr, '')
})
