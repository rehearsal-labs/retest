import assert from 'node:assert/strict'
import { describe, test as check } from 'node:test'
import { rawAccessHas, rawAccessHowTo } from '../../src/protocol/raw-access.ts'

// Lane D9: every refusal that points to raw Playwright access ends with one sentence, which names the thing Retest leaves
// out and how to turn raw access on.

describe('the sentence a refusal ends with when raw Playwright access has what Retest leaves out', () => {
  check('names the thing and how to turn raw access on', () => {
    assert.equal(rawAccessHas('page.on()'), 'Raw Playwright access has page.on(): give the test { raw: true } and call page.raw().')
    assert.equal(rawAccessHas('>>'), 'Raw Playwright access has >>: give the test { raw: true } and call page.raw().')
  })

  check('says how to turn it on in the words the guide uses', () => {
    assert.equal(rawAccessHowTo, 'give the test { raw: true } and call page.raw()')
    assert.ok(rawAccessHas('it').endsWith(`${rawAccessHowTo}.`))
  })
})
