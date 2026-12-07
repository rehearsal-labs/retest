import assert from 'node:assert/strict'
import { test } from 'node:test'
import { checkDocSamples } from '../../scripts/ci/check-doc-samples.ts'

test('every runnable code sample in README.md and docs/ passes against the fixture app', async () => {
  const { samples, files } = await checkDocSamples()
  assert.ok(samples > 0, 'at least one runnable sample ran')
  assert.ok(files > 0, 'at least one documentation file contributed samples')
})
