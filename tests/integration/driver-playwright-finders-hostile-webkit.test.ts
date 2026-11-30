import { test } from 'node:test'
import { drivenByPlaywright } from './engines.ts'

// The phase review's findings 1 and 11 on WebKit with the Playwright driver: a selector string reaches Playwright only as
// one CSS or XPath part, and a page that makes every getter lie changes no field of a look.
if (drivenByPlaywright()) {
  process.env['RETEST_TEST_ENGINE'] = 'webkit'
  await import('./driver-playwright-finders-hostile.test.ts')
} else {
  test('the hostile finders suite on WebKit', (t) => t.skip("it is about the Playwright driver's look and selectors"))
}
