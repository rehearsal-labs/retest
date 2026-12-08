import type { TestContext } from 'node:test'
import type { RetestEvent } from '../../src/protocol/events.ts'
import type { FinishedRun } from './cli-harness.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { formatSessionId } from '../../src/protocol/evidence.ts'
import { testId } from '../../src/protocol/run-folder.ts'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import { openApp } from './browser-harness.ts'
import { budgets, configSource, eventsOf, filesHolding, hostScript, runHost, runProject, testNamed, writeProject } from './cli-harness.ts'
import { assertLooksStayWithTheirSession, assertShowsAccount, attemptEvents, holders, runHostProgram, signInSetup, TASK_APP_PASSWORD } from './participants-harness.ts'

// Multi-participant session isolation (four signed-in accounts on one origin), per-attempt generated reference
// workflows with decoy records, and owner/host SessionBudget enforcement under workers and cancellation.

const fourFile = 'tests/four.retest.ts'
const fourAccounts = { alpha: 'alpha-account', beta: 'beta-account', gamma: 'gamma-account', delta: 'delta-account' }
const fourApps = Object.keys(fourAccounts)
const fourStarting = `{ apps: ${JSON.stringify(fourApps)}, state: ${JSON.stringify(Object.fromEntries(fourApps.map((app) => [app, `${app}-signed-in`])))} }`
const fourHandles = fourApps.join(', ')

function eachFourSignedIn(): string {
  return Object.entries(fourAccounts)
    .map(([app, account]) => `  await expect(${app}.getByTestId('shared-account')).toHaveText('Signed in as ${account}')\n  await expect(${app}.getByTestId('stored-user')).toHaveText('${account}')`)
    .join('\n')
}

const fourTests = `import { expect, secret, test } from '@rehearsal-labs/retest'

${Object.entries(fourAccounts)
  .map(([app, account]) => signInSetup(`${app}-signed-in`, app, account))
  .join('\n\n')}

test('four accounts stay apart in one test', ${fourStarting}, async ({ ${fourHandles} }) => {
  await Promise.all([${fourApps.map((app) => `${app}.goto('/shared')`).join(', ')}])
${eachFourSignedIn()}
})

test('four accounts are captured in four sessions', ${fourStarting}, async ({ ${fourHandles} }) => {
  await Promise.all([${fourApps.map((app) => `${app}.goto('/shared')`).join(', ')}])
${eachFourSignedIn()}
  await expect(delta.getByTestId('record-status')).toHaveText('A status no page shows')
})
`

test('four participants with their own signed-in states keep cookies, storage, looks and evidence apart in one test', async (t) => {
  const app = await openApp(t)
  const flow = testId(fourFile, 'four accounts stay apart in one test')
  const checks = Object.entries(fourAccounts).flatMap(([name, account]) => [
    `{ kind: 'text', id: '${name}-signed-in', app: '${name}', text: 'Signed in as ${account}' }`,
    ...Object.entries(fourAccounts)
      .filter(([other]) => other !== name)
      .map(([other, otherAccount]) => `{ kind: 'text', id: '${name}-not-${other}', app: '${name}', text: '${otherAccount}', absent: true }`),
  ])
  const config = `{
  apps: { ${fourApps.map((name) => `${name}: chrome({ baseUrl: ${JSON.stringify(app.url)} })`).join(', ')} },
  states: ${JSON.stringify(fourApps.map((name) => `${name}-signed-in`))},
  secrets: { password: () => process.env['HOST_PASSWORD'] ?? '' },
}`
  const options = `hostChecks: { ${JSON.stringify(flow)}: [${checks.join(', ')}] },
    requirement: { version: 'participants-v1' },`
  const root = await writeProject(t, { 'package.json': '{ "type": "module" }\n', 'host.ts': hostScript({ config, files: [fourFile], options }), [fourFile]: fourTests })
  const run = await runHost(t, { cwd: root, command: [process.execPath, '--conditions=retest-source', 'host.ts'], env: { HOST_PASSWORD: TASK_APP_PASSWORD } })

  assert.equal(run.exit.code, 1, run.stderr)
  for (const name of fourApps) assert.equal(testNamed(run, `${name}-signed-in`).status, 'passed', name)
  // Each app's setups are a lane of their own and the lanes run side by side, so the states are saved in no fixed order.
  assert.deepEqual(
    eventsOf(run.events, 'state.saved')
      .map((event) => [event.state, event.app].join(' '))
      .toSorted(),
    fourApps.map((name) => `${name}-signed-in ${name}`).toSorted(),
  )

  const passed = testNamed(run, 'four accounts stay apart in one test')
  assert.equal(passed.status, 'passed', passed.failure?.message)
  assert.equal(passed.hostChecks?.length, 16)
  assert.ok(passed.hostChecks?.every((check) => check.status === 'passed'), 'the parent read each page signed in as its own account and no other')
  assert.deepEqual(
    eventsOf(run.events, 'state.restored').filter((event) => event.attemptId === passed.attemptId).map((event) => [event.app, event.state]),
    fourApps.map((name) => [name, `${name}-signed-in`]),
  )
  assert.deepEqual(
    passed.execution?.startingState,
    fourApps.map((name) => ({ app: name, browserStorage: 'saved', state: `${name}-signed-in`, backendData: 'unavailable' })),
  )
  assert.equal(passed.execution?.requirement?.checks.length, 16)
  assert.deepEqual(passed.execution?.sessions.map((session) => [session.app, session.sessionId]), fourApps.map((name) => [name, formatSessionId(passed.attemptId, name)]))
  assert.equal(new Set(passed.execution?.sessions.map((session) => session.sessionId)).size, 4, 'four sessions, four ids')
  const judged = eventsOf(run.events, 'assertion.passed').filter((event) => event.testId === passed.testId)
  assert.ok(judged.length >= 8 && judged.every((event) => event.judgedBy === 'parent'), 'the parent judged every passed assertion on its own looks')
  assertLooksStayWithTheirSession(run, passed.attemptId, fourAccounts)

  const captured = testNamed(run, 'four accounts are captured in four sessions')
  assert.deepEqual([captured.status, captured.failure?.class, captured.ending?.kind], ['failed', 'check_failed', 'assertion_failed'])
  assert.match(captured.failure?.message ?? '', /A status no page shows/, 'the test failed at its intended check, not earlier')
  assert.deepEqual(
    captured.evidence.map((shot) => [shot.app, shot.sessionId, shot.attemptId]),
    fourApps.map((name) => [name, formatSessionId(captured.attemptId, name), captured.attemptId]),
  )
  const accountOf: Readonly<Record<string, string>> = fourAccounts
  for (const shot of captured.evidence) assertShowsAccount(run.output, shot.path, accountOf[shot.app ?? ''] ?? 'no account')
  const shotEvents = eventsOf(attemptEvents(run.events, captured.attemptId), 'evidence.captured')
  assert.deepEqual(shotEvents.map((event) => [event.session, event.sessionId]), captured.evidence.map((shot) => [shot.app, shot.sessionId]))
  assertLooksStayWithTheirSession(run, captured.attemptId, fourAccounts)
  assert.deepEqual(filesHolding(run.output, TASK_APP_PASSWORD), [])
})

const refFile = 'tests/reference.retest.ts'
const refAccounts = { owner: 'owner-a', member: 'member-b' }
const refTitle = 'Quarterly report'
const refVariable = 'RETEST_E2E_PARTICIPANTS_PASSWORD'

const refTests = `import { randomUUID } from 'node:crypto'
import { expect, secret, test } from '@rehearsal-labs/retest'

${signInSetup('owner-account', 'owner', refAccounts.owner)}

${signInSetup('member-account', 'member', refAccounts.member)}

test('the member reads the exact record the owner made', { apps: ['owner', 'member'], state: { owner: 'owner-account', member: 'member-account' } }, async ({ owner, member }) => {
  const reference = 'record-' + randomUUID()
  await owner.goto('/shared')
  await expect(owner.getByTestId('shared-account')).toHaveText('Signed in as ${refAccounts.owner}')
  await owner.getByLabel('Reference').fill(reference)
  await owner.getByLabel('Title').fill(${JSON.stringify(refTitle)})
  await owner.getByRole('button', { name: 'Create record' }).click()
  await expect(owner.getByTestId('record-status')).toHaveText('Created ' + reference)
  await member.goto('/shared/record?reference=' + encodeURIComponent(reference))
  await expect(member.getByTestId('shared-account')).toHaveText('Signed in as ${refAccounts.member}')
  await expect(member.getByTestId('record-reference-shown')).toHaveText(reference)
  await expect(member.getByTestId('record-title-shown')).toHaveText(${JSON.stringify(refTitle)})
  await expect(member.getByTestId('record-owner')).toHaveText('${refAccounts.owner}')
})
`

async function referenceProject(t: TestContext, url: string): Promise<string> {
  return writeProject(t, {
    'retest.config.ts': configSource(`{
  apps: { owner: chrome({ baseUrl: ${JSON.stringify(url)} }), member: chrome({ baseUrl: ${JSON.stringify(url)} }) },
  states: ['owner-account', 'member-account'],
  secrets: { password: env('${refVariable}') },
}`),
    [refFile]: refTests,
  })
}

function referenceRead(run: FinishedRun): string {
  const result = testNamed(run, 'the member reads the exact record the owner made')
  const checked = eventsOf(run.events, 'assertion.passed').find(
    (event) => event.attemptId === result.attemptId && event.session === 'member' && event.locator?.by === 'testId' && event.locator.value === 'record-reference-shown',
  )
  assert.ok(checked?.expected !== null && checked?.expected !== undefined, 'the parent recorded the reference the member checked')
  assert.equal(checked.judgedBy, 'parent')
  return checked.expected.text
}

test('the owner makes a record under a reference the test generated, and the member reads that exact record, not one with the same title', async (t) => {
  const app = await openApp(t)
  for (const [reference, createdBy] of [
    ['decoy-1', 'someone-else'],
    ['decoy-2', 'owner-a'],
  ]) {
    const seeded = await fetch(new URL('/shared/api/seed', app.url), { method: 'POST', body: JSON.stringify({ reference, title: refTitle, createdBy }) })
    assert.equal(seeded.status, 201)
  }
  const root = await referenceProject(t, app.url)
  const first = await runProject(t, root, { env: { [refVariable]: TASK_APP_PASSWORD }, timeouts: budgets() })
  assert.equal(first.exit.code, 0, first.stderr)
  const second = await runProject(t, root, { env: { [refVariable]: TASK_APP_PASSWORD }, timeouts: budgets() })
  assert.equal(second.exit.code, 0, second.stderr)

  const read = [referenceRead(first), referenceRead(second)]
  assert.notEqual(read[0], read[1], 'each attempt generated a reference of its own')
  for (const reference of read) assert.match(reference, /^record-[0-9a-f-]{36}$/)
  const records = app.sharedRecords()
  assert.deepEqual(
    records.map((record) => [record.title, record.createdBy, record.reference.startsWith('record-') ? 'generated' : record.reference]),
    [
      [refTitle, 'someone-else', 'decoy-1'],
      [refTitle, 'owner-a', 'decoy-2'],
      [refTitle, 'owner-a', 'generated'],
      [refTitle, 'owner-a', 'generated'],
    ],
    'four records share the title, so the title alone could not say which one the member read',
  )
  assert.deepEqual(records.slice(2).map((record) => record.reference), read, 'the member of each run read the record the owner of that run made')

  for (const run of [first, second]) {
    const result = testNamed(run, 'the member reads the exact record the owner made')
    assertLooksStayWithTheirSession(run, result.attemptId, refAccounts)
    const made = eventsOf(run.events, 'action.completed').filter((event) => event.attemptId === result.attemptId).map((event) => `${event.session} ${event.command}`)
    assert.deepEqual(made, ['owner goto', 'owner fill', 'owner fill', 'owner click', 'member goto'], 'the owner made the record and the member only read it')
    assert.deepEqual(filesHolding(run.output, TASK_APP_PASSWORD), [])
  }
})

const holdMs = 700

function holdingFile(letter: string, name: string, twoApps: boolean, hold: string): string {
  const two = twoApps
    ? `

test('${letter} holds with two apps', { apps: ['web', 'admin'] }, async ({ web, admin }) => {
  await Promise.all([web.goto('${hold}'), admin.goto('${hold}')])
  await expect(web.getByTestId('held-name')).toHaveText('${name}')
  await expect(admin.getByTestId('held-name')).toHaveText('${name}')
})`
    : ''
  return `import { expect, test } from '@rehearsal-labs/retest'

test('${letter} holds with one app', async ({ page }) => {
  await page.goto('${hold}')
  await expect(page.getByTestId('held-name')).toHaveText('${name}')
})${two}
`
}

function holdingFiles(name: string, hold = `/holders/hold?name=${name}&ms=${holdMs}`): Record<string, string> {
  return Object.fromEntries(['a', 'b', 'c', 'd'].map((letter, index) => [`tests/${letter}.retest.ts`, holdingFile(letter, name, index < 2, hold)]))
}

const limitAppsConfig = (url: string): string => `{ apps: { web: chrome({ baseUrl: ${JSON.stringify(url)} }), admin: chrome({ baseUrl: ${JSON.stringify(url)} }) }, defaultApp: 'web' }`
const limitFiles = ['a', 'b', 'c', 'd'].map((letter) => `tests/${letter}.retest.ts`)

function reserved(events: readonly RetestEvent[]): Extract<RetestEvent, { type: 'session.reserved' }>[] {
  return eventsOf(events, 'session.reserved')
}

test('under workers, concurrent attempts never hold more sessions than the configured limits, and without limits they would', async (t) => {
  const app = await openApp(t)

  const control = await writeProject(t, {
    'retest.config.ts': configSource(limitAppsConfig(app.url)),
    ...holdingFiles('unlimited', '/holders/hold?name=unlimited&barrier=3&ms=10000'),
  })
  const free = await runProject(t, control, { args: ['--workers', '4'], timeouts: budgets() })
  assert.equal(free.exit.code, 0, free.stderr)
  assert.ok((await holders(app.url, 'unlimited')).most >= 3, 'without limits, three or more pages held at once')

  const options = `workers: 4,
    sessions: { owner: 'agent-1', budget: new (await import('@rehearsal-labs/retest/runner')).SessionBudget({ perOwner: 2, host: 2 }), waitMs: 30000 },`
  const root = await writeProject(t, { 'package.json': '{ "type": "module" }\n', 'host.ts': hostScript({ config: limitAppsConfig(app.url), files: limitFiles, options }), ...holdingFiles('limited') })
  const run = await runHost(t, { cwd: root, command: [process.execPath, '--conditions=retest-source', 'host.ts'] })
  assert.equal(run.exit.code, 0, run.stderr)
  assert.equal(run.returned.counts.passed, 6)
  const counted = await holders(app.url, 'limited')
  assert.deepEqual([counted.holds, counted.current], [8, 0], 'every page held once and let go')
  assert.ok(counted.most <= 2, `the app saw ${counted.most} pages hold at once, at most the 2 sessions allowed`)
  assert.equal(counted.most, 2, 'the two-app tests did hold two at once')
  const events = reserved(run.events)
  assert.equal(events.length, 6, 'every attempt reserved its sessions before it started')
  assert.ok(events.every((event) => event.active.host <= 2 && event.active.owner <= 2 && event.owner === 'agent-1'))
  assert.ok(events.some((event) => event.waitedMs > 0), 'some attempt waited for sessions')
  for (const event of events) {
    const started = run.events.find((each) => each.type === 'test.started' && each.attemptId === event.attemptId)
    assert.ok(started !== undefined && started.sequence > event.sequence, 'sessions are reserved before the attempt starts')
  }
})

function twoOwnersProgram(url: string): string {
  return `import { chrome, defineConfig } from '@rehearsal-labs/retest'
import { resolveSecrets, runFiles, SessionBudget, validateConfig } from '@rehearsal-labs/retest/runner'
import { join } from 'node:path'

const folder = process.argv.at(-1) ?? ''
const loaded = validateConfig(defineConfig({ apps: { web: chrome({ baseUrl: ${JSON.stringify(url)} }) } }), join(process.cwd(), 'host.config.ts'))
if (!loaded.ok) throw new Error(loaded.failure.message)
const secrets = resolveSecrets(loaded.config, {})
if (!secrets.ok) throw new Error(secrets.failure.message)
const budget = new SessionBudget({ perOwner: 2, host: 3 })
const timeouts = ${JSON.stringify(defaultTimeouts)}
const run = (owner, files) => runFiles({
  files, rootDir: process.cwd(), apps: { kind: 'config', config: loaded.config, secrets: secrets.secrets }, timeouts,
  outputDir: join(folder, owner), headless: true, signal: new AbortController().signal, workers: 3, lastRunFile: false,
  sessions: { owner, budget, waitMs: 60000 },
}, [])
const results = await Promise.all([run('owner-a', ['tests/a1.retest.ts', 'tests/a2.retest.ts', 'tests/a3.retest.ts']), run('owner-b', ['tests/b1.retest.ts', 'tests/b2.retest.ts', 'tests/b3.retest.ts'])])
const peak = budget.peak()
const after = budget.snapshot()
process.stdout.write(JSON.stringify({ exitCodes: results.map((result) => result.exitCode), failures: results.map((result) => result.failure === undefined ? null : result.failure.class + ' ' + result.failure.message), peak: { host: peak.host, owners: Object.fromEntries(peak.owners) }, after: { host: after.host, waiting: after.waiting } }) + '\\n')
`
}

function ownerFile(owner: string, index: number): string {
  return `import { expect, test } from '@rehearsal-labs/retest'

test('${owner} ${index} holds', async ({ page }) => {
  await page.goto('/holders/hold?name=host-wide&ms=${holdMs}')
  await expect(page.getByTestId('held-name')).toHaveText('host-wide')
  await page.goto('/holders/hold?name=${owner}&ms=${holdMs}')
  await expect(page.getByTestId('held-name')).toHaveText('${owner}')
})
`
}

test('two owners share one host budget without oversubscribing it, and both get through', async (t) => {
  const app = await openApp(t)
  const projectFiles: Record<string, string> = { 'package.json': '{ "type": "module" }\n', 'host.ts': twoOwnersProgram(app.url) }
  for (const index of [1, 2, 3]) {
    projectFiles[`tests/a${index}.retest.ts`] = ownerFile('owner-a', index)
    projectFiles[`tests/b${index}.retest.ts`] = ownerFile('owner-b', index)
  }
  const root = await writeProject(t, projectFiles)
  const hosted = await runHostProgram(t, root, 'host.ts', ['owner-a', 'owner-b'])
  assert.equal(hosted.code, 0, hosted.stderr)
  const printed: unknown = JSON.parse(hosted.stdout.trim().split('\n').at(-1) ?? '{}')
  assert.deepEqual(printed, { exitCodes: [0, 0], failures: [null, null], peak: { host: 3, owners: { 'owner-a': 2, 'owner-b': 2 } }, after: { host: 0, waiting: 0 } })

  const hostWide = await holders(app.url, 'host-wide')
  assert.deepEqual([hostWide.holds, hostWide.current], [6, 0])
  assert.ok(hostWide.most <= 3, `the host held ${hostWide.most} at once, at most 3`)
  for (const owner of ['owner-a', 'owner-b']) {
    const own = await holders(app.url, owner)
    assert.deepEqual([own.holds, own.current], [3, 0], `${owner} ran all its tests`)
    assert.ok(own.most <= 2, `${owner} held ${own.most} at once, at most 2`)
    const events = reserved(hosted.runs[owner]?.events ?? [])
    assert.equal(events.length, 3)
    assert.ok(events.every((event) => event.owner === owner && event.active.owner <= 2 && event.active.host <= 3))
    assert.equal(hosted.runs[owner]?.result?.exitCode, 0)
  }
  const waited = ['owner-a', 'owner-b'].flatMap((owner) => reserved(hosted.runs[owner]?.events ?? [])).filter((event) => event.waitedMs > 0)
  assert.ok(waited.length > 0, 'six attempts on three host sessions: some waited, and every one was served')
})

function cancelProgram(url: string): string {
  return `import { chrome, defineConfig } from '@rehearsal-labs/retest'
import { resolveSecrets, runFiles, SessionBudget, validateConfig } from '@rehearsal-labs/retest/runner'
import { join } from 'node:path'

const folder = process.argv.at(-1) ?? ''
const loaded = validateConfig(defineConfig({ apps: { web: chrome({ baseUrl: ${JSON.stringify(url)} }) } }), join(process.cwd(), 'host.config.ts'))
if (!loaded.ok) throw new Error(loaded.failure.message)
const secrets = resolveSecrets(loaded.config, {})
if (!secrets.ok) throw new Error(secrets.failure.message)
let turn = 0
let turning = false
const turns = () => {
  if (!turning) {
    turning = true
    setImmediate(() => {
      turn += 1
      turning = false
    })
  }
  return turn
}
const budget = new SessionBudget({ perOwner: 1, host: 1 }, turns)
const timeouts = ${JSON.stringify(defaultTimeouts)}
const stop = new AbortController()
let waitingWhenStopped = -1
let hostWhenStopped = -1
let watching = false
async function stopInsideTheHold() {
  const endsAt = performance.now() + timeouts.setup
  while (performance.now() < endsAt) {
    const response = await fetch(new URL('/holders?name=cancelled', ${JSON.stringify(url)}))
    const { current } = await response.json()
    if (current > 0 && budget.snapshot().waiting === 2) break
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  waitingWhenStopped = budget.snapshot().waiting
  hostWhenStopped = budget.snapshot().host
  stop.abort({ class: 'interrupted', message: 'The host stopped the run while sessions were held and asked for.' })
}
const reporter = {
  name: 'stopper',
  onEvent: (event) => {
    if (event.type !== 'session.reserved' || watching) return
    watching = true
    void stopInsideTheHold()
  },
  onRunEnd: () => undefined,
}
const options = (output, files, signal) => ({
  files, rootDir: process.cwd(), apps: { kind: 'config', config: loaded.config, secrets: secrets.secrets }, timeouts,
  outputDir: join(folder, output), headless: true, signal, workers: 3, lastRunFile: false, sessions: { owner: 'agent-1', budget, waitMs: 60000 },
})
const stopped = await runFiles(options('stopped', ['tests/a.retest.ts', 'tests/b.retest.ts', 'tests/c.retest.ts'], stop.signal), [reporter])
const after = budget.snapshot()
const next = await runFiles(options('next', ['tests/quick.retest.ts'], new AbortController().signal), [])
process.stdout.write(JSON.stringify({ stopped: stopped.exitCode, waitingWhenStopped, hostWhenStopped, after: { host: after.host, waiting: after.waiting }, next: next.exitCode }) + '\\n')
`
}

test('cancelling a run gives back the sessions it held and the ones it was waiting for, within a bounded time', async (t) => {
  const app = await openApp(t)
  const long = (letter: string): string => `import { expect, test } from '@rehearsal-labs/retest'

test('${letter} holds for long', async ({ page }) => {
  await page.goto('/holders/hold?name=cancelled&release=1')
  await expect(page.getByTestId('held-name')).toHaveText('cancelled')
})
`
  const root = await writeProject(t, {
    'package.json': '{ "type": "module" }\n',
    'host.ts': cancelProgram(app.url),
    'tests/a.retest.ts': long('a'),
    'tests/b.retest.ts': long('b'),
    'tests/c.retest.ts': long('c'),
    'tests/quick.retest.ts': `import { expect, test } from '@rehearsal-labs/retest'\n\ntest('runs at once', async ({ page }) => {\n  await page.goto('/holders/hold?name=next&ms=0')\n  await expect(page.getByTestId('held-name')).toHaveText('next')\n})\n`,
  })
  const hosted = await runHostProgram(t, root, 'host.ts', ['stopped', 'next'])
  assert.equal(hosted.code, 0, hosted.stderr)
  const printed: unknown = JSON.parse(hosted.stdout.trim().split('\n').at(-1) ?? '{}')
  assert.deepEqual(
    printed,
    { stopped: 130, waitingWhenStopped: 2, hostWhenStopped: 1, after: { host: 0, waiting: 0 }, next: 0 },
    'one attempt held the only session and two waited when the run stopped; afterwards nothing is held or waiting, and the next run ran',
  )
  assert.deepEqual(await holders(app.url, 'cancelled'), { current: 0, most: 1, holds: 1, cut: 1 }, 'the stopped run ended the hold it was in by closing its page, and did not wait for it')
  const stopped = hosted.runs['stopped']?.result
  assert.equal(stopped?.status, 'interrupted')
  const statuses = stopped?.files.flatMap((file) => file.tests.map((each) => each.status)).sort()
  assert.deepEqual(statuses, ['error', 'not_run', 'not_run'], 'the attempt that held the session was stopped and the two waiting never ran')
  const next = reserved(hosted.runs['next']?.events ?? [])
  assert.deepEqual(next.map((event) => event.waitedMs), [0], 'the next run got its session in the turn it asked for it')
})

function abortedOwnerProgram(url: string): string {
  return `import { chrome, defineConfig } from '@rehearsal-labs/retest'
import { resolveSecrets, runFiles, SessionBudget, validateConfig } from '@rehearsal-labs/retest/runner'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const folder = process.argv.at(-1) ?? ''
const loaded = validateConfig(defineConfig({ apps: { web: chrome({ baseUrl: ${JSON.stringify(url)} }) } }), join(process.cwd(), 'host.config.ts'))
if (!loaded.ok) throw new Error(loaded.failure.message)
const secrets = resolveSecrets(loaded.config, {})
if (!secrets.ok) throw new Error(secrets.failure.message)
const budget = new SessionBudget({ perOwner: 1, host: 1 })
const timeouts = ${JSON.stringify(defaultTimeouts)}
const stop = new AbortController()
const reservedA = Promise.withResolvers()
const times = {}
const reporter = (owner) => ({
  name: owner,
  onEvent: (event) => {
    if (event.type === 'session.reserved') {
      times[owner + ' reserved'] = performance.now()
      if (owner === 'owner-a') reservedA.resolve()
    }
    if (event.type === 'session.released') {
      times[owner + ' released'] = performance.now()
      times[owner + ' after'] = event.after
    }
  },
  onRunEnd: () => undefined,
})
const options = (owner, file, signal) => ({
  files: [file], rootDir: process.cwd(), apps: { kind: 'config', config: loaded.config, secrets: secrets.secrets }, timeouts,
  outputDir: join(folder, owner), headless: true, signal, workers: 1, lastRunFile: false, sessions: { owner, budget, waitMs: 60000 },
})
const first = runFiles(options('owner-a', 'tests/a.retest.ts', stop.signal), [reporter('owner-a')])
await reservedA.promise
const second = runFiles(options('owner-b', 'tests/b.retest.ts', new AbortController().signal), [reporter('owner-b')])
const stageStop = new AbortController()
const stageEndsAt = performance.now() + timeouts.setup
const holding = (async () => {
  let heldSince
  for (;;) {
    const remaining = stageEndsAt - performance.now()
    if (remaining <= 0) throw new Error('Owner A did not hold its page while owner B waited within the setup budget.')
    const signal = AbortSignal.any([stageStop.signal, AbortSignal.timeout(Math.ceil(remaining))])
    const response = await fetch(new URL('/holders?name=one-at-a-time', ${JSON.stringify(url)}), { signal })
    const { current } = await response.json()
    const now = performance.now()
    if (now >= stageEndsAt) throw new Error('Owner A did not hold its page while owner B waited within the setup budget.')
    if (current === 1 && budget.snapshot().waiting === 1) {
      heldSince ??= now
      if (now - heldSince >= 201) return
    } else {
      heldSince = undefined
    }
    await delay(Math.min(20, stageEndsAt - now), undefined, { signal: stageStop.signal })
  }
})()
try {
  await Promise.race([
    holding,
    first.then(() => { throw new Error('Owner A ended before its page held the counter while owner B waited.') }),
  ])
  const waiting = budget.snapshot().waiting
  stop.abort({ class: 'interrupted', message: 'The host stopped the first owner while the second waited.' })
  const [a, b] = await Promise.all([first, second])
  process.stdout.write(JSON.stringify({ a: a.exitCode, b: b.exitCode, waiting, after: times['owner-a after'] }) + '\\n')
} finally {
  stageStop.abort()
  stop.abort({ class: 'interrupted', message: 'The host stopped the first owner while the second waited.' })
  await Promise.allSettled([holding, first, second])
}
`
}

test('a stopped owner gives its session to the next only once its context is closed, so the app never sees both at once', async (t) => {
  const app = await openApp(t)
  const root = await writeProject(t, {
    'package.json': '{ "type": "module" }\n',
    'host.ts': abortedOwnerProgram(app.url),
    'tests/a.retest.ts': `import { expect, test } from '@rehearsal-labs/retest'\n\ntest('a holds the only session', async ({ page }) => {\n  await page.goto('/shared/holding?name=one-at-a-time&ms=9500')\n  await expect(page.getByTestId('holding')).toBeVisible()\n  await expect(page.getByTestId('never-shown')).toBeVisible({ timeout: 9000 })\n})\n`,
    'tests/b.retest.ts': `import { expect, test } from '@rehearsal-labs/retest'\n\ntest('b waits for it', async ({ page }) => {\n  await page.goto('/holders/hold?name=one-at-a-time&ms=500')\n  await expect(page.getByTestId('held-name')).toHaveText('one-at-a-time')\n})\n`,
  })
  const hosted = await runHostProgram(t, root, 'host.ts', ['owner-a', 'owner-b'])
  assert.equal(hosted.code, 0, hosted.stderr)
  const printed: unknown = JSON.parse(hosted.stdout.trim().split('\n').at(-1) ?? '{}')
  assert.deepEqual(printed, { a: 130, b: 0, waiting: 1, after: 'contexts_closed' }, 'owner-b waited, owner-a closed its context before giving the session back, and owner-b then ran')
  const counted = await holders(app.url, 'one-at-a-time')
  assert.deepEqual([counted.holds, counted.most, counted.current], [2, 1, 0], 'the app never saw both pages at once')
  const waited = reserved(hosted.runs['owner-b']?.events ?? [])
  assert.ok((waited[0]?.waitedMs ?? 0) > 200, `owner-b waited ${waited[0]?.waitedMs} ms for the session`)
  const released = eventsOf(hosted.runs['owner-a']?.events ?? [], 'session.released')
  assert.deepEqual(released.map((event) => event.after), ['contexts_closed'])
  const givenBack = Date.parse(released[0]?.time ?? '')
  const taken = Date.parse(waited[0]?.time ?? '')
  assert.ok(givenBack <= taken, `owner-a gave the session back at ${released[0]?.time}, before owner-b took it at ${waited[0]?.time}`)
})
