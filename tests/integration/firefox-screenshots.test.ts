import assert from 'node:assert/strict'
import { test } from 'node:test'
import { drivenByPlaywright, sharedSuiteSkip } from './engines.ts'

// The fixed screenshots suite, a page's baseline missing, written and compared through the CLI, run unchanged on
// Firefox: the harness configures the browser through tests/integration/engines.ts, and every assertion is the Chromium
// suite's own. An element's picture and a device scale factor of 2 are Chromium's: that case says so, and an element's
// check on Firefox is refused by name.
// Retest's own Firefox driver runs where its platform check allows; the Playwright driver runs Firefox everywhere.
const unsupported = sharedSuiteSkip('firefox')
if (unsupported === undefined) {
  process.env['RETEST_TEST_ENGINE'] = 'firefox'
  const { elementBaseline, elementRefusal } = await import('./screenshots.test.ts')
  // SURFACE.md C-058, filled: the Playwright driver takes an element's picture on every engine; Retest's own Firefox
  // driver refuses it by name.
  if (drivenByPlaywright()) {
    test('an element\'s picture is taken on Firefox, clipped to its box at the page\'s scale', async (t) => {
      const written = await elementBaseline(t)
      assert.deepEqual([written.width, written.height, written.scale, written.colour], [120, 80, '1', [217, 79, 48]])
    })
  } else test('an element\'s picture is refused on Firefox, by name', async (t) => {
    const refused = await elementRefusal(t)
    assert.equal(refused.failure.class, 'unsupported')
    assert.match(refused.failure.message, /^Retest takes a picture of one element on Chrome and Chromium only, and not on Firefox yet, so it took none\. Compare the whole page instead\./)
  })
} else {
  test('the screenshots suite on Firefox', (t) => t.skip(unsupported))
}
