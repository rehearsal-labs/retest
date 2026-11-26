// The runner-before-action suite on Firefox: the rules the runner judges before and after an action, through whole runs.
process.env['RETEST_TEST_ENGINE'] = 'firefox'
await import('./runner-before-action.test.ts')
