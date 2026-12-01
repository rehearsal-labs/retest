// The lamp shop through the whole door on Firefox: run --keep, look, try and close, from the command line and over MCP.
process.env['RETEST_TEST_ENGINE'] = 'firefox'
await import('./door-sample-door.test.ts')
