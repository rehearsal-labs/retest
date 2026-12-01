// The lamp shop through the whole door on WebKit: run --keep, look, try and close, from the command line and over MCP.
process.env['RETEST_TEST_ENGINE'] = 'webkit'
await import('./door-sample-door.test.ts')
