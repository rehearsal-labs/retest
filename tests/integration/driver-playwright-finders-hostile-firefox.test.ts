import { test } from 'node:test'

// The phase review's findings 1 and 11 on Firefox with the Playwright driver: a selector string reaches Playwright only as
// one CSS or XPath part, and a page that makes every getter lie changes no field of a look.
process.env['RETEST_TEST_ENGINE'] = 'firefox'
await import('./driver-playwright-finders-hostile.test.ts')
