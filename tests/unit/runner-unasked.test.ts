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

  test('nothing opened, and a page whose driver cannot say, give no failure', async () => {
    const found = await askUnasked(
      [
        ['web', pageWith(0)],
        ['admin', pageWith('none')],
      ],
      { several: true, location: at, timeoutMs: 100 },
    )
    assert.deepEqual(found, [])
  })

  // Review finding 4: a page that can say and gave no answer leaves a picker's fate unknown, which is never a pass.
  test('a page that can say and does not answer is given up on soon after the time, and the test cannot pass on it', async () => {
    const startedAt = performance.now()
    const found = await askUnasked([['shop', pageWith('silent')]], { several: true, location: at, timeoutMs: 100 })
    assert.ok(performance.now() - startedAt < 1000, 'a silent page is given up on soon after the time')
    assert.deepEqual(found, [
      {
        class: 'outcome_unknown',
        message: "Retest asked the page of shop what it opened after the test's last action and got no answer, so whether a file picker went unseen is unknown.",
        location: at,
      },
    ])
  })

  test("a page that answers after the ask's own time, within its grace, still has its count read", async () => {
    const slow: Pick<OwnedPage, 'files'> = { files: { armFileChooser: () => ({ opened: new Promise<never>(() => {}), release: () => undefined }), unasked: () => new Promise<number>((resolve) => setTimeout(() => resolve(1), 150)) } }
    const found = await askUnasked([['web', slow]], { several: false, location: at, timeoutMs: 100 })
    assert.deepEqual(found.map((failure) => failure.details?.['pickers']), [1])
  })
})
