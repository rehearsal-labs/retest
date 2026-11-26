import type { ExecutorBuild } from '../../src/native/executors.ts'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { freePort, startExecutor } from '../../src/native/executor-process.ts'
import { OwnedProcess } from '../../src/native/processes.ts'
import { ExecutorClient } from '../../src/native/webdriver-client.ts'
import { earlyClock } from './early-waits-clock.ts'
import { fakeTools, startedProcesses } from './native-fake-tools.ts'
import { alive } from './native-fake-executor.ts'
import { unixOnly } from '../support/platform-skip.ts'

// No Firefox process is started. The fake ownership system never sends an OS signal.
test('native executor readiness sends its final status probe after early timers', { skip: unixOnly("the macOS driver's own machinery, whose fake tools are shell scripts, does not run on Windows") }, async (t) => {
  const fake = await fakeTools(t)
  await fake.configure({ executorStart: 'runner-not-ready' })
  const products = join(fake.root, 'derived', 'Build', 'Products')
  await fs.mkdir(join(products, 'Debug'), { recursive: true })
  const xctestrun = join(products, 'WebDriverAgentRunner_macosx26.5-arm64.xctestrun')
  await fs.writeFile(xctestrun, 'fake test run')
  const build: ExecutorBuild = { schemaVersion: 1, executor: 'mac2', version: '4.3.6', commit: 'f38257191fa9f273a684f6a9c8c2b16d1272bd09', key: 'k', xcode: { version: '26.5', build: '17F42' }, sdk: 'macosx26.5', architecture: 'arm64', origin: 'adopted', derivedDataPath: join(fake.root, 'derived'), xctestrun, products: join(products, 'Debug'), productsSha256: 'p', xctestrunSha256: 'x', recordedAt: new Date().toISOString(), licenses: [], notices: [] }
  const port = await freePort()
  const hostTimer = setTimeout
  const clock = earlyClock(t, 120); const probes: number[] = []
  let cleanup = false
  const cleanupStarted = Promise.withResolvers<void>()
  const resumeCleanup = Promise.withResolvers<void>()
  const originalStop = OwnedProcess.prototype.stop
  t.mock.method(OwnedProcess.prototype, 'stop', async function (this: OwnedProcess, graceMs: number) {
    cleanup = true
    cleanupStarted.resolve()
    await resumeCleanup.promise
    return originalStop.call(this, graceMs)
  })
  // Startup filesystem and process discovery settle without spending this fake clock. Once probing begins,
  // early timers advance it, so the test measures the readiness loop rather than host startup cost.
  t.mock.method(ExecutorClient.prototype, 'status', async () => {
    probes.push(clock.now()); clock.spend()
    return { status: 'answered', value: { ready: false, os: undefined }, durationMs: 0 }
  })
  const starting = startExecutor({ executor: 'mac2', build, destination: 'platform=macOS,arch=arm64', port, environment: {}, logFile: join(fake.root, 'executor.log'), resultFolder: join(fake.root, 'result'), tools: fake.tools, bounds: { timeoutMs: 120 }, isRunnerApp: (command) => command.includes('WebDriverAgentRunner-Runner'), tie: 'command' })
  try {
    await clock.run(Promise.race([starting, cleanupStarted.promise]), () => probes.length > 0 && clock.now() < 120, () => new Promise<void>(resolve => hostTimer(resolve, 1)))
  } finally {
    // Ownership cleanup talks to a worker with its own real monotonic clock. Only readiness uses early timers.
    clock.restore()
    resumeCleanup.resolve()
  }
  const result = await starting
  assert.ok(cleanup, `the failed readiness start awaited owned-process cleanup: ${JSON.stringify(result)}`)
  assert.ok(!result.ok && result.failure.class === 'setup_failed', JSON.stringify(result))
  assert.match(result.failure.message, /did not answer \/status within 120 ms/)
  assert.ok((probes.at(-1) ?? -1) >= 120, `last probe at ${probes.at(-1)}: ${probes.join(', ')}`)
  assert.ok((probes.at(-1) ?? Infinity) < 122, 'the final readiness probe is bounded')
  // Cleanup has a separate bound and is not part of readiness's final status read.
  assert.deepEqual((await startedProcesses(fake.root)).filter(alive), [], 'all owned fake processes ended')
  assert.deepEqual(result.leftRunning, [])
  assert.equal(result.failure.details?.['also'], undefined, 'owned-process cleanup reported no failure')
})
