import assert from 'node:assert/strict'
import { test } from 'node:test'

// The fixed screenshots suite, a page's baseline missing, written and compared through the CLI, run unchanged on
// Firefox: the harness configures the browser through tests/integration/engines.ts, and every assertion is the Chromium
// suite's own.
process.env['RETEST_TEST_ENGINE'] = 'firefox'
const { elementBaseline } = await import('./screenshots.test.ts')
// SURFACE.md C-058: an element's picture is taken on every engine.
test('an element\'s picture is taken on Firefox, clipped to its box at the page\'s scale', async (t) => {
  const written = await elementBaseline(t)
  assert.deepEqual([written.width, written.height, written.scale, written.colour], [120, 80, '1', [217, 79, 48]])
})
