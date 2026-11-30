import type { OwnedPage } from '../../src/browser/contract.ts'
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { askUnasked, pickersAfterBody } from '../../src/runner/unasked.ts'

// R8 at the end of a test's body (finding 5 of the phase B review): the runner asks each page once what it opened that
// nobody waited for since the last action, and a file picker fails the test in the runner's words.

const at = { file: 'tests/a.retest.ts', line: 7, column: 3 }

// A page whose files say how many pickers it opened unasked, or that cannot say, or that never answers.
function pageWith(unasked: number | 'none' | 'silent'): Pick<OwnedPage, 'files'> {
  const files = unasked === 'none' ? { armFileChooser: () => ({ opened: new Promise<never>(() => {}), release: () => undefined }) } : {
    armFileChooser: () => ({ opened: new Promise<never>(() => {}), release: () => undefined }),
    unasked: () => (unasked === 'silent' ? new Promise<number>(() => {}) : Promise.resolve(unasked)),
  }
  return { files }
}

describe('what a page opened after the last action', () => {
  test('a file picker fails the test, placed at the last action, with the rule in its details', async () => {
    const found = await askUnasked([['web', pageWith(1)]], { several: false, location: at, timeoutMs: 200 })
    assert.deepEqual(found, [
      {
        class: 'not_actionable',
        message: "The page opened a file picker after the test's last action, and nothing was waiting for one. Retest closed the picker.",
        location: at,
        details: { picker: 'file', pickers: 1, rule: 'R8' },
      },
    ])
  })

  test('a test with several apps names the app, and counts the pickers', () => {
    assert.equal(pickersAfterBody({ app: 'admin', count: 2, location: undefined }).message, "The page of admin opened 2 file pickers after the test's last action, and nothing was waiting for one. Retest closed them.")
  })

  test('nothing opened, a page that cannot say, and a page that does not answer in time give no failure', async () => {
    const startedAt = performance.now()
    const found = await askUnasked(
      [
        ['web', pageWith(0)],
        ['admin', pageWith('none')],
        ['shop', pageWith('silent')],
      ],
      { several: true, location: at, timeoutMs: 100 },
    )
    assert.deepEqual(found, [])
    assert.ok(performance.now() - startedAt < 1000, 'a silent page is given up on at the time')
  })
})
