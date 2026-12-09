import type { Failure } from '../../src/protocol/failures.ts'
import type { RegisteredTest } from '../../src/protocol/messages.ts'
import type { FileResult, RunResult, TestResult } from '../../src/protocol/result.ts'
import type { TagExpression } from '../../src/runner/contract.ts'
import type { CollectedTests, Plan, PlannedFile, PlannedTest } from '../../src/runner/plan.ts'
import type { Schedule, Visit } from '../../src/runner/schedule.ts'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, test } from 'node:test'
import { validateConfig } from '../../src/config/validate.ts'
import { lastRunFile } from '../../src/protocol/last-run.ts'
import { variantKey } from '../../src/protocol/variant.ts'
import { focusOf, onlyRefusal } from '../../src/runner/focus.ts'
import { lastRunOf, writeLastRun } from '../../src/runner/last-run.ts'
import { countTests, interruptedExitCode, interruptionOf, runOutcome, stopReasonOf, stopSignalOf, stoppedExitCode, testStatus } from '../../src/runner/outcome.ts'
import { collectedTest, planTests } from '../../src/runner/plan.ts'
import { collectConfig, runConfig } from '../../src/runner/run-config.ts'
import { attemptKey, phasesOf, scheduleRun } from '../../src/runner/schedule.ts'
import { describeTags, emptySelectionFailure, matchesTags, selectionProblem, testSelected, variantSelected } from '../../src/runner/selection.ts'
import { searchSetups } from '../../src/runner/setup-search.ts'
import { testVariants } from '../../src/runner/variants.ts'
import { appWith, at, configOf, planOf, registered, target } from '../support/plans.ts'
import { tempFolder } from '../support/temp-folder.ts'

function visits(schedule: Schedule): string[] {
  return named(schedule.visits)
}

function named(list: readonly Visit[]): string[] {
  return list.map((visit) => `${visit.file}: ${visit.attempts.map((attempt) => `${attempt.test.registered.name} ${variantKey(attempt.targets)}`).join(', ')}`)
}

describe('planTests', () => {
  const config = configOf({
    apps: { web: appWith('chromium', 'beta'), admin: target('chromium') },
    defaultApp: 'web',
    tags: ['smoke', 'slow'],
    states: ['signed-in', 'admin-in'],
  })

  function failed(file: PlannedFile | undefined): string {
    assert.ok(file !== undefined && !file.ok, 'the file failed its checks')
    return file.failure.message
  }

  test('the single-app mode: every test uses page, once, and lists without apps or variants', () => {
    const single = collectConfig(undefined)
    const plan = planOf(single, { 'tests/a.retest.ts': [registered('saves', 3)] })
    const [file] = plan.files
    assert.ok(file?.ok)
    const [planned] = file.tests
    assert.deepEqual([planned?.apps, planned?.variants], [['page'], [{ page: 'page' }]])
    assert.deepEqual(planned === undefined ? undefined : collectedTest(planned, single), {
      testId: 'tests/a.retest.ts > saves',
      name: 'saves',
      location: at(3),
    })
  })

  test('a test without apps uses the default app, and lists its apps, variants, tags, describe path and setup mark', () => {
    const describes = [{ name: 'archive', location: at(2) }]
    const plan = planOf(config, {
      'tests/a.retest.ts': [registered('archives', 3, { describes, tags: ['smoke'] }), registered('signed-in', 9, { setup: true })],
    })
    const [file] = plan.files
    assert.ok(file?.ok)
    const [archives, setup] = file.tests.map((planned) => collectedTest(planned, config))
    assert.deepEqual(archives, {
      testId: 'tests/a.retest.ts > archive > archives',
      name: 'archives',
      location: at(3),
      describePath: ['archive'],
      tags: ['smoke'],
      apps: ['web'],
      variants: [{ web: 'chromium' }, { web: 'beta' }],
    })
    assert.equal(setup?.setup, true)
    assert.deepEqual(plan.setups.get('signed-in')?.usable, true)
  })

  test('an app the config lacks, an app listed twice, or no app to fall back on fails the file at the test', () => {
    const plan = planOf(config, { 'tests/a.retest.ts': [registered('uses', 4, { apps: ['web', 'mobile', 'web'] })] })
    const [file] = plan.files
    assert.ok(file !== undefined && !file.ok)
    assert.equal(file.failure.class, 'collection_failed')
    assert.deepEqual(file.failure.location, at(4))
    assert.equal(file.failure.message, '"uses": It uses the app "mobile", which the config does not have. The config\'s apps are web, admin.')
    assert.equal(file.failure.details?.['also'], 'collection_failed: "uses": It lists the app "web" twice.')
    const several = configOf({ apps: { web: target('chromium'), admin: target('chromium') } })
    assert.equal(
      failed(planOf(several, { 'tests/a.retest.ts': [registered('uses', 4)] }).files[0]),
      '"uses": It declares no apps, and the config has several with no defaultApp. Name its apps, or set defaultApp.',
    )
  })

  test('a tag or state the config does not list is a problem; without such a list any name goes', () => {
    const plan = planOf(config, {
      'tests/a.retest.ts': [registered('tagged', 2, { tags: ['smok'] })],
      'tests/b.retest.ts': [registered('signed-out', 2, { setup: true })],
    })
    assert.equal(failed(plan.files[0]), '"tagged": The tag "smok" is not in the config\'s tags: smoke, slow.')
    assert.equal(failed(plan.files[1]), '"signed-out": The state "signed-out" is not in the config\'s states: signed-in, admin-in.')
    const open = configOf({ apps: { web: target('chromium') } })
    assert.equal(planOf(open, { 'tests/a.retest.ts': [registered('tagged', 2, { tags: ['anything'] })] }).files[0]?.ok, true)
  })

  test('a state no setup saves is a problem for the test that needs it', () => {
    const plan = planOf(config, { 'tests/a.retest.ts': [registered('needs', 5, { state: 'signed-in' })] })
    assert.equal(
      failed(plan.files[0]),
      '"needs": No setup in this run saves the state "signed-in". Declare test.setup("signed-in", ...) in a file this run includes.',
    )
  })

  test('a setup in another file provides its state; a setup for another app does not', () => {
    const plan = planOf(config, {
      'tests/archive.retest.ts': [registered('archives', 2, { state: 'signed-in' }), registered('admin page', 6, { apps: ['admin'], state: 'signed-in' })],
      'tests/sign-in.retest.ts': [registered('signed-in', 2, { setup: true })],
    })
    assert.equal(failed(plan.files[0]), '"admin page": The setup that saves "signed-in" uses the app "web", not "admin".')
    assert.equal(plan.files[1]?.ok, true)
  })

  test('state by app: each app needs its own setup, and a key the test does not use is a problem', () => {
    const plan = planOf(config, {
      'tests/a.retest.ts': [
        registered('signed-in', 2, { setup: true }),
        registered('admin-in', 3, { setup: true, apps: ['admin'] }),
        registered('both', 5, { apps: ['web', 'admin'], state: { web: 'signed-in', admin: 'admin-in' } }),
      ],
      'tests/b.retest.ts': [registered('stray', 2, { state: { admin: 'admin-in' } })],
    })
    const [first] = plan.files
    assert.ok(first?.ok)
    assert.deepEqual([...(first.tests[2]?.states ?? [])], [['web', 'signed-in'], ['admin', 'admin-in']])
    assert.equal(failed(plan.files[1]), '"stray": Its state names the app "admin", which it does not use.')
  })

  test('two setups for one state: the second file fails, and the first stays the one that runs', () => {
    const plan = planOf(config, {
      'tests/a.retest.ts': [registered('signed-in', 2, { setup: true })],
      'tests/b.retest.ts': [registered('signed-in', 7, { setup: true })],
    })
    assert.equal(plan.files[0]?.ok, true)
    assert.equal(
      failed(plan.files[1]),
      '"signed-in": The state "signed-in" is also saved by the setup at tests/a.retest.ts:2. Give each setup its own name.',
    )
    assert.equal(plan.setups.get('signed-in')?.test.file, 'tests/a.retest.ts')
  })

  test('a setup whose file fails its checks is known, and marked as not usable', () => {
    const plan = planOf(config, {
      'tests/a.retest.ts': [registered('signed-in', 2, { setup: true }), registered('tagged', 4, { tags: ['nope'] })],
      'tests/b.retest.ts': [registered('needs', 2, { state: 'signed-in' })],
    })
    assert.equal(plan.files[0]?.ok, false)
    assert.equal(plan.files[1]?.ok, true)
    assert.equal(plan.setups.get('signed-in')?.usable, false)
  })

  test('two test.for rows that make one name, and two describe blocks with one name, fail the file', () => {
    const rows = planOf(config, {
      'tests/a.retest.ts': [
        registered('archives "x"', 4, { row: { template: 'archives "$title"', index: 0 } }),
        registered('archives "x"', 4, { row: { template: 'archives "$title"', index: 2 } }),
      ],
    })
    assert.equal(failed(rows.files[0]), 'test.for rows 1 and 3 both make the name "archives \\"x\\"". Give each row its own name.')
    const blocks = planOf(config, {
      'tests/a.retest.ts': [
        registered('one', 3, { describes: [{ name: 'archive', location: at(2) }] }),
        registered('two', 8, { describes: [{ name: 'archive', location: at(7) }] }),
      ],
    })
    const [file] = blocks.files
    assert.ok(file !== undefined && !file.ok)
    assert.equal(file.failure.message, 'Two test.describe blocks are named "archive", on lines 2 and 7. Give each its own name.')
    assert.deepEqual(file.failure.location, at(7))
  })

  test('a test whose apps have several targets each fails without a runs entry for them', () => {
    const matrix = configOf({ apps: { web: appWith('chromium', 'beta'), mobile: appWith('pixel', 'iphone') }, defaultApp: 'web' })
    const plan = planOf(matrix, { 'tests/a.retest.ts': [registered('syncs', 2, { apps: ['web', 'mobile'] })] })
    assert.match(failed(plan.files[0]), /no entry in runs names all of them/)
  })

  test('a file that could not be collected stays as it was', () => {
    const problem = { class: 'collection_failed' as const, message: 'Could not load it.' }
    const plan = planTests([{ file: 'tests/a.retest.ts', ok: false, failure: problem }], config)
    assert.deepEqual(plan.files, [{ file: 'tests/a.retest.ts', ok: false, failure: problem }])
  })
})

describe('runConfig and last run', () => {
  function loaded() {
    const config = validateConfig({ apps: { web: appWith('stable'), admin: appWith('stable') }, defaultApp: 'web' }, '/work/retest.config.ts')
    assert.ok(config.ok)
    return config.config
  }

  describe('runConfig', () => {
    test('the single-app mode is one app, page, whose one target is the browser given, with no variants', () => {
      const single = runConfig({ kind: 'browser', browserPath: '/usr/bin/chromium', baseUrl: 'http://127.0.0.1:4173' })
      assert.ok(single.ok)
      assert.equal(single.config.variants, false)
      assert.equal(single.config.defaultApp, 'page')
      assert.deepEqual(single.config.apps.get('page'), {
        name: 'page',
        baseUrl: 'http://127.0.0.1:4173',
        targets: new Map([['page', { name: 'page', browser: 'chromium', headless: true, executablePath: '/usr/bin/chromium' }]]),
      })
    })

    test('base URLs from the command line replace the apps’ own', () => {
      const configured = runConfig({ kind: 'config', config: loaded(), secrets: new Map(), baseUrls: { admin: 'https://preview.example' } })
      assert.ok(configured.ok)
      assert.equal(configured.config.variants, true)
      assert.equal(configured.config.apps.get('admin')?.baseUrl, 'https://preview.example')
      assert.equal(configured.config.apps.get('web')?.baseUrl, 'http://127.0.0.1:4173')
    })

    test('a base URL for an unknown app, or one that is not a web address, is a usage failure naming each', () => {
      const configured = runConfig({ kind: 'config', config: loaded(), secrets: new Map(), baseUrls: { mobile: 'http://x', web: 'ftp://x' } })
      assert.deepEqual(configured, {
        ok: false,
        failure: {
          class: 'usage',
          message: '--base-url names the app "mobile", which the config does not have. --base-url for web must be an http or https URL, received "ftp://x".',
        },
      })
    })
  })

  describe('the last run', () => {
    const result: Pick<RunResult, 'runId' | 'finishedAt' | 'files'> = {
      runId: 'run-1',
      finishedAt: '2026-09-30T12:00:00.000Z',
      files: [
        {
          file: 'tests/a.retest.ts',
          collection: 'ok',
          tests: (['passed', 'failed', 'error', 'not_run'] as const).map((status, index) => ({
            testId: `tests/a.retest.ts > test ${index}`,
            name: `test ${index}`,
            file: 'tests/a.retest.ts',
            location: at(index + 1),
            ...(index === 1 ? { variant: { web: 'beta' }, variantKey: 'web=beta' } : {}),
            attemptId: `attempt${index}`,
            status,
            durationMs: 0,
            assertionCount: 0,
            evidence: [],
          })),
        },
      ],
    }

    test('lists each test that failed, ended in an error or did not run, with its variant key when it has one', () => {
      assert.deepEqual(lastRunOf(result), {
        schemaVersion: 1,
        runId: 'run-1',
        finishedAt: '2026-09-30T12:00:00.000Z',
        tests: [
          { testId: 'tests/a.retest.ts > test 1', variantKey: 'web=beta', status: 'failed' },
          { testId: 'tests/a.retest.ts > test 2', status: 'error' },
          { testId: 'tests/a.retest.ts > test 3', status: 'not_run' },
        ],
      })
    })

    test('is written whole, its folder made, and replaced by the next run', () => {
      const file = join(tempFolder('last-run-'), lastRunFile)
      writeLastRun(file, lastRunOf(result))
      writeLastRun(file, { ...lastRunOf(result), runId: 'run-2', tests: [] })
      assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { schemaVersion: 1, runId: 'run-2', finishedAt: '2026-09-30T12:00:00.000Z', tests: [] })
    })
  })
})

describe('testVariants', () => {
  const config = configOf({
    apps: {
      web: appWith('chromium', 'beta'),
      mobile: appWith('pixel', 'iphone'),
      admin: target('chromium'),
      member: target('chromium'),
    },
    runs: [
      { web: 'chromium', mobile: 'pixel' },
      { web: 'beta', mobile: 'iphone', admin: 'chromium' },
      { web: 'beta', mobile: 'iphone' },
    ],
  })

  test('apps with one target each run once', () => {
    assert.deepEqual(testVariants(['admin', 'member'], config), { ok: true, variants: [{ admin: 'chromium', member: 'chromium' }] })
  })

  test('one app with several targets runs once per target, in the config order, beside the fixed apps', () => {
    assert.deepEqual(testVariants(['admin', 'web'], config), {
      ok: true,
      variants: [
        { admin: 'chromium', web: 'chromium' },
        { admin: 'chromium', web: 'beta' },
      ],
    })
  })

  test('two apps with several targets each run only the pairings runs lists, each once', () => {
    assert.deepEqual(testVariants(['mobile', 'web'], config), {
      ok: true,
      variants: [
        { mobile: 'pixel', web: 'chromium' },
        { mobile: 'iphone', web: 'beta' },
      ],
    })
  })

  test('with no runs entry naming all of them, there is no variant and the message says what to add', () => {
    const unlisted = configOf({ apps: { web: appWith('chromium', 'beta'), mobile: appWith('pixel', 'iphone') } })
    assert.deepEqual(testVariants(['web', 'mobile'], unlisted), {
      ok: false,
      message: 'This test uses "web" and "mobile", which have several targets each, and no entry in runs names all of them. Add one to runs.',
    })
  })

  test('an entry naming only some of the apps does not count', () => {
    const partial = configOf({
      apps: { web: appWith('chromium', 'beta'), mobile: appWith('pixel', 'iphone'), desk: appWith('mac', 'linux') },
      runs: [{ web: 'chromium', mobile: 'pixel' }],
    })
    assert.equal(testVariants(['web', 'mobile', 'desk'], partial).ok, false)
  })
})

describe('selection', () => {
  const tag = (name: string): TagExpression => ({ kind: 'tag', tag: name })
  const not = (operand: TagExpression): TagExpression => ({ kind: 'not', operand })
  const and = (left: TagExpression, right: TagExpression): TagExpression => ({ kind: 'and', left, right })
  const or = (left: TagExpression, right: TagExpression): TagExpression => ({ kind: 'or', left, right })

  const config = configOf({ apps: { web: appWith('stable', 'beta') }, tags: ['smoke', 'slow', 'auth'] })
  const describes = [{ name: 'archive', location: at(10) }]
  const plan = planOf(config, {
    'tests/a.retest.ts': [
      registered('saves a task', 3, { tags: ['smoke'] }),
      registered('archives a task', 12, { describes, tags: ['slow'] }),
      registered('archives "one"', 20, { describes, row: { template: 'archives "$title"', index: 0 } }),
      registered('archives "two"', 20, { describes, row: { template: 'archives "$title"', index: 1 } }),
    ],
  })

  function planned(name: string): PlannedTest {
    const [file] = plan.files
    const found = file?.ok === true ? file.tests.find((each) => each.registered.name === name) : undefined
    assert.ok(found)
    return found
  }

  describe('testSelected', () => {
    test('--grep matches a substring of the full title, describe blocks included', () => {
      assert.equal(testSelected(planned('archives a task'), { grep: 'archive > archives' }), true)
      assert.equal(testSelected(planned('saves a task'), { grep: 'archive' }), false)
    })

    test('--grep as a pattern matches every title alike, whatever the pattern last matched', () => {
      const pattern = /task$/g
      assert.equal(testSelected(planned('saves a task'), { grep: pattern }), true)
      assert.equal(testSelected(planned('archives a task'), { grep: pattern }), true)
      assert.equal(testSelected(planned('archives "one"'), { grep: /TASK/i }), false)
    })

    test('--tag applies its expression to the tags each test has', () => {
      assert.equal(testSelected(planned('saves a task'), { tags: and(tag('smoke'), not(tag('slow'))) }), true)
      assert.equal(testSelected(planned('archives a task'), { tags: and(tag('smoke'), not(tag('slow'))) }), false)
      assert.equal(testSelected(planned('archives "one"'), { tags: not(or(tag('smoke'), tag('slow'))) }), true)
    })

    test('file:line keeps the test, test.for row or describe block declared on that line', () => {
      const lines = (line: number) => ({ locations: [{ file: 'tests/a.retest.ts', line }] })
      assert.deepEqual(['saves a task', 'archives a task', 'archives "one"'].map((name) => testSelected(planned(name), lines(10))), [false, true, true])
      assert.equal(testSelected(planned('archives "one"'), lines(20)), true)
      assert.equal(testSelected(planned('saves a task'), lines(4)), false)
    })

    test('file:line#row keeps one row of the test.for declared on that line, counted from 1', () => {
      const row = (line: number, number: number) => ({ locations: [{ file: 'tests/a.retest.ts', line, row: number }] })
      assert.deepEqual(['archives "one"', 'archives "two"'].map((name) => testSelected(planned(name), row(20, 2))), [false, true])
      assert.deepEqual(['archives "one"', 'archives "two"'].map((name) => testSelected(planned(name), row(20, 1))), [true, false])
      assert.equal(testSelected(planned('archives "two"'), row(20, 3)), false, 'a row the list does not have')
      assert.equal(testSelected(planned('archives a task'), row(12, 1)), false, 'a test that is not a row')
      assert.equal(testSelected(planned('archives "one"'), row(10, 1)), false, 'a row names the test.for line, not its block')
      const both = { locations: [{ file: 'tests/a.retest.ts', line: 20, row: 1 }, { file: 'tests/a.retest.ts', line: 3 }] }
      assert.deepEqual(['saves a task', 'archives "one"', 'archives "two"'].map((name) => testSelected(planned(name), both)), [true, true, false])
    })

    test('a file named with lines narrows only itself; other files keep every test', () => {
      assert.equal(testSelected(planned('saves a task'), { locations: [{ file: 'tests/b.retest.ts', line: 3 }] }), true)
    })
  })

  describe('variantSelected', () => {
    test('--target keeps the variants that use the named target for every app named', () => {
      assert.equal(variantSelected('id', { web: 'beta' }, { targets: { web: 'beta' } }), true)
      assert.equal(variantSelected('id', { web: 'stable' }, { targets: { web: 'beta' } }), false)
      assert.equal(variantSelected('id', { admin: 'chromium' }, { targets: { web: 'beta' } }), false)
    })

    test('--last-failed keeps each test for the variant it recorded, or for every variant when it recorded none', () => {
      const lastFailed = [
        { testId: 'a', variantKey: 'web=beta', status: 'failed' as const },
        { testId: 'b', status: 'not_run' as const },
      ]
      assert.equal(variantSelected('a', { web: 'beta' }, { lastFailed }), true)
      assert.equal(variantSelected('a', { web: 'stable' }, { lastFailed }), false)
      assert.equal(variantSelected('b', { web: 'stable' }, { lastFailed }), true)
      assert.equal(variantSelected('c', undefined, { lastFailed }), false)
      assert.equal(variantSelected('c', undefined, { lastFailed: [] }), false)
    })
  })

  describe('selectionProblem', () => {
    test('a tag the config does not list, an unknown app or target, and a line in a file not in the run are usage failures', () => {
      const problem = selectionProblem(
        {
          tags: and(tag('smoke'), not(tag('flaky'))),
          targets: { web: 'canary', mobile: 'pixel' },
          locations: [{ file: 'tests/z.retest.ts', line: 3 }],
        },
        ['tests/a.retest.ts'],
        config,
      )
      assert.deepEqual(problem, {
        class: 'usage',
        message: [
          'The tag "flaky" is not in the config\'s tags: smoke, slow, auth.',
          'The app "web" has no target "canary". Its targets are stable, beta.',
          '--target names the app "mobile", which the config does not have.',
          'tests/z.retest.ts:3 names a file this run does not include.',
        ].join(' '),
      })
    })

    test('a selection that fits the run has no problem, and a config without tags accepts any tag', () => {
      assert.equal(selectionProblem({ tags: tag('smoke'), targets: { web: 'beta' } }, [], config), undefined)
      assert.equal(selectionProblem({ tags: tag('anything') }, [], configOf({ apps: { web: appWith('stable') } })), undefined)
    })
  })

  describe('describing a selection', () => {
    test('writes tag expressions back with the parentheses they need', () => {
      assert.equal(describeTags(and(tag('smoke'), not(tag('slow')))), 'smoke and not slow')
      assert.equal(describeTags(and(or(tag('a'), tag('b')), tag('c'))), '(a or b) and c')
      assert.equal(describeTags(not(and(tag('a'), tag('b')))), 'not (a and b)')
      assert.equal(matchesTags(or(tag('a'), tag('b')), ['b']), true)
    })

    test('an empty selection names every filter it applied', () => {
      assert.deepEqual(
        emptySelectionFailure({
          grep: /save/i,
          tags: tag('smoke'),
          locations: [{ file: 'tests/a.retest.ts', line: 4 }],
          lastFailed: [],
          targets: { web: 'beta' },
        }),
        {
          class: 'usage',
          message: 'No test matches --grep /save/i, --tag "smoke", tests/a.retest.ts:4, --last-failed (the last run left no failed test) and --target web=beta.',
        },
      )
      assert.equal(emptySelectionFailure({}).message, 'No test matches the files given.')
      assert.equal(emptySelectionFailure({ grep: 'save' }).message, 'No test matches --grep "save".')
      assert.equal(emptySelectionFailure({ locations: [{ file: 'tests/a.retest.ts', line: 20, row: 3 }] }).message, 'No test matches tests/a.retest.ts:20#3.')
      // Each target as the command line takes it: one --target for each app.
      assert.equal(emptySelectionFailure({ targets: { web: 'beta', api: 'stable' } }).message, 'No test matches --target api=stable and --target web=beta.')
    })
  })
})

describe('scheduleRun', () => {
  const config = configOf({ apps: { web: appWith('stable', 'beta') } })

  // The plan's files in the order a run passes them: a dependent file before the setup's file.
  const plan = planOf(config, {
    'tests/archive.retest.ts': [
      registered('archives', 2, { state: 'signed-in', tags: ['smoke'] }),
      registered('lists', 6),
    ],
    'tests/sign-in.retest.ts': [registered('signed-in', 2, { setup: true })],
  })

  test('setups run first, once per target, then every other test file by file with its runs together', () => {
    const schedule = scheduleRun(plan, {}, true)
    assert.deepEqual(visits(schedule), [
      'tests/sign-in.retest.ts: signed-in web=stable, signed-in web=beta',
      'tests/archive.retest.ts: archives web=stable, archives web=beta, lists web=stable, lists web=beta',
    ])
    assert.equal(schedule.selected, 6)
  })

  test("each target's setups run in a lane of their own, and a file's tests on each target in a visit of their own, repeats together", () => {
    const phases = phasesOf(scheduleRun(plan, {}, true).visits)
    assert.deepEqual(phases.setups.map(named), [['tests/sign-in.retest.ts: signed-in web=stable'], ['tests/sign-in.retest.ts: signed-in web=beta']])
    assert.deepEqual(named(phases.tests), ['tests/archive.retest.ts: archives web=stable, lists web=stable', 'tests/archive.retest.ts: archives web=beta, lists web=beta'])
    const mixed = planOf(configOf({ apps: { web: appWith('stable', 'beta'), admin: target('chromium') }, defaultApp: 'web' }), {
      'tests/a.retest.ts': [registered('audits', 2, { apps: ['admin'] }), registered('archives', 4), registered('reviews', 6, { apps: ['admin'] })],
    })
    assert.deepEqual(named(phasesOf(scheduleRun(mixed, {}, true).visits).tests), [
      'tests/a.retest.ts: audits admin=chromium, archives web=stable, reviews admin=chromium',
      'tests/a.retest.ts: archives web=beta',
    ])
    const repeated = phasesOf(scheduleRun(plan, { grep: 'lists' }, true, undefined, 2).visits).tests
    assert.deepEqual(repeated.map((visit) => visit.attempts.map((attempt) => `${variantKey(attempt.targets)} ${attempt.repeat}`)), [['web=stable 1', 'web=stable 2'], ['web=beta 1', 'web=beta 2']])
  })

  test("a file's visits split by target whichever targets its tests ran on last, and a test limited to one target joins its visit", () => {
    const pair = configOf({ apps: { web: appWith('one', 'two'), admin: appWith('x', 'y') }, defaultApp: 'web', runs: [{ web: 'two', admin: 'x' }] })
    const file = planOf(pair, { 'tests/a.retest.ts': [registered('first', 2), registered('second', 4), registered('syncs', 6, { apps: ['web', 'admin'] })] })
    const lastFailed = [
      { testId: 'tests/a.retest.ts > first', variantKey: 'web=two', status: 'failed' as const },
      { testId: 'tests/a.retest.ts > second', variantKey: 'web=one', status: 'failed' as const },
      { testId: 'tests/a.retest.ts > second', variantKey: 'web=two', status: 'failed' as const },
    ]
    const again = phasesOf(scheduleRun(file, { lastFailed }, true).visits).tests
    assert.deepEqual(named(again), ['tests/a.retest.ts: second web=one', 'tests/a.retest.ts: first web=two, second web=two'])
    assert.deepEqual(again.map((visit) => visit.target), ['web=one', 'web=two'])
    const limited = phasesOf(scheduleRun(file, {}, true).visits).tests
    assert.deepEqual(named(limited), ['tests/a.retest.ts: first web=one, second web=one', 'tests/a.retest.ts: first web=two, second web=two, syncs admin=x,web=two'])
  })

  test('a setup the selection leaves out still runs, for the targets its dependents use and no others', () => {
    const schedule = scheduleRun(plan, { tags: { kind: 'tag', tag: 'smoke' }, targets: { web: 'beta' } }, true)
    assert.deepEqual(visits(schedule), ['tests/sign-in.retest.ts: signed-in web=beta', 'tests/archive.retest.ts: archives web=beta'])
    assert.equal(schedule.selected, 1)
  })

  test('a setup no selected test needs does not run', () => {
    assert.deepEqual(visits(scheduleRun(plan, { grep: 'lists' }, true)), ['tests/archive.retest.ts: lists web=stable, lists web=beta'])
  })

  test('a setup selected and needed runs once', () => {
    const schedule = scheduleRun(plan, { grep: /signed-in|archives/ }, true)
    const keys = schedule.visits.flatMap((visit) => visit.attempts.map(attemptKey))
    assert.equal(new Set(keys).size, keys.length)
    assert.equal(schedule.visits[0]?.attempts.length, 2)
  })

  test('a setup whose file failed its checks is not scheduled; its dependents still are', () => {
    const broken = planOf(config, {
      'tests/archive.retest.ts': [registered('archives', 2, { state: 'signed-in' })],
      'tests/sign-in.retest.ts': [registered('signed-in', 2, { setup: true }), registered('tagged', 5, { apps: ['nope'] })],
    })
    assert.deepEqual(visits(scheduleRun(broken, {}, true)), ['tests/archive.retest.ts: archives web=stable, archives web=beta'])
  })

  test("the single-app mode's attempts have no variant, so the last run's entries match them by test id", () => {
    const single = planOf(configOf({ apps: { page: appWith('page') } }), { 'tests/a.retest.ts': [registered('saves', 2), registered('lists', 4)] })
    const lastFailed = [{ testId: 'tests/a.retest.ts > lists', variantKey: 'page=page', status: 'failed' as const }]
    assert.equal(scheduleRun(single, { lastFailed }, false).selected, 0)
    assert.equal(scheduleRun(single, { lastFailed: [{ testId: 'tests/a.retest.ts > lists', status: 'failed' }] }, false).selected, 1)
  })

  test('nothing selected leaves no visit', () => {
    assert.deepEqual(scheduleRun(plan, { grep: 'nothing like it' }, true), { visits: [], selected: 0, skipped: [] })
  })
})

describe('searchSetups', () => {
  const location = { file: 'tests/x.retest.ts', line: 1, column: 1 }

  function registeredItem(name: string, options: Partial<RegisteredTest> = {}): RegisteredTest {
    return { name, location, ...options }
  }

  const setup = (name: string, options: Partial<RegisteredTest> = {}): RegisteredTest => registeredItem(name, { setup: true, ...options })

  // A project whose files the search can find, and a loader that answers for each from `files` and counts its calls.
  function project(files: Record<string, RegisteredTest[] | 'broken'>) {
    const root = tempFolder('setup-search-')
    for (const file of Object.keys(files)) {
      mkdirSync(dirname(join(root, file)), { recursive: true })
      writeFileSync(join(root, file), '')
    }
    const loads: string[] = []
    const collect = async (file: string): Promise<CollectedTests> => {
      loads.push(file)
      const tests = files[file]
      if (tests === undefined || tests === 'broken') return { file, ok: false, failure: { class: 'collection_failed', message: 'broken' } }
      return { file, ok: true, tests }
    }
    return { root, loads, collect }
  }

  const archive: CollectedTests = {
    file: 'tests/archive.retest.ts',
    ok: true,
    tests: [registeredItem('archives', { state: 'signed-in' }), registeredItem('lists')],
  }

  test('takes only the setups that save a missing state, and loads files in path order until every one is found', async () => {
    const { root, loads, collect } = project({
      'tests/archive.retest.ts': archive.ok ? archive.tests : [],
      'tests/a-other.retest.ts': [registeredItem('other'), setup('unused')],
      'tests/b-sign-in.retest.ts': [registeredItem('beside'), setup('signed-in'), setup('also-unused')],
      'tests/c-later.retest.ts': [setup('signed-in')],
    })
    const search = await searchSetups({ rootDir: root, collected: [archive], collect })
    assert.deepEqual(search, { borrowed: [{ file: 'tests/b-sign-in.retest.ts', ok: true, tests: [setup('signed-in')], borrowed: true }], unreadable: [] })
    assert.deepEqual(loads, ['tests/a-other.retest.ts', 'tests/b-sign-in.retest.ts'], 'the named file is not loaded again, and the search stops once done')
  })

  test('loads nothing when every state has its setup among the collected files', async () => {
    const { root, loads, collect } = project({ 'tests/sign-in.retest.ts': [setup('signed-in')] })
    const signIn: CollectedTests = { file: 'tests/sign-in.retest.ts', ok: true, tests: [setup('signed-in')] }
    assert.deepEqual(await searchSetups({ rootDir: root, collected: [archive, signIn], collect }), { borrowed: [], unreadable: [] })
    assert.deepEqual(loads, [])
  })

  test('a setup that starts from a state brings its setup too, from a file already looked through', async () => {
    const needsAdmin: CollectedTests = { file: 'tests/archive.retest.ts', ok: true, tests: [registeredItem('archives', { state: { web: 'admin' } })] }
    const { root, collect } = project({
      'tests/a-sign-in.retest.ts': [setup('signed-in')],
      'tests/b-admin.retest.ts': [setup('admin', { state: 'signed-in' })],
    })
    const search = await searchSetups({ rootDir: root, collected: [needsAdmin], collect })
    assert.deepEqual(search.borrowed.map((entry) => [entry.file, entry.ok ? entry.tests.map((each) => each.name) : []]), [
      ['tests/a-sign-in.retest.ts', ['signed-in']],
      ['tests/b-admin.retest.ts', ['admin']],
    ])
  })

  test('names every file it could not load, and borrows nothing when no file saves the state', async () => {
    const { root, collect } = project({ 'tests/a-broken.retest.ts': 'broken', 'tests/b-plain.retest.ts': [registeredItem('plain')] })
    assert.deepEqual(await searchSetups({ rootDir: root, collected: [archive], collect }), { borrowed: [], unreadable: ['tests/a-broken.retest.ts'] })
  })
})

describe('test controls: focus, marks and locks in a plan', () => {
  const config = configOf({ apps: { web: appWith('stable') }, locks: ['inbox', 'account'] })
  const inB = 'tests/b.retest.ts'

  function block(name: string, line: number, only?: true, file = 'tests/a.retest.ts'): NonNullable<RegisteredTest['describes']>[number] {
    return { name, location: at(line, file), ...(only === undefined ? {} : { only }) }
  }

  function kept(plan: Plan): string[] {
    const focus = focusOf(plan)
    const tests = plan.files.flatMap((file) => (file.ok ? file.tests : []))
    return tests.filter((each) => focus?.keeps(each) !== false).map((each) => each.testId)
  }

  describe('focusOf', () => {
    test('no test or block marked only leaves the run as it is', () => {
      const plan = planOf(config, { 'tests/a.retest.ts': [registered('saves', 2), registered('lists', 4)] })
      assert.equal(focusOf(plan), undefined)
    })

    test('test.only keeps the tests it marks in every file, and counts what it left out', () => {
      const plan = planOf(config, {
        'tests/a.retest.ts': [registered('saves', 2, { only: true }), registered('lists', 4)],
        'tests/b.retest.ts': [registered('archives', 2, { location: at(2, inB) }), registered('signed-in', 6, { location: at(6, inB), setup: true })],
      })
      assert.deepEqual(kept(plan), ['tests/a.retest.ts > saves'])
      assert.deepEqual(focusOf(plan)?.narrowed, { only: [at(2)], kept: 1, collected: 3 }, 'setups count on neither side')
    })

    test('a block marked only keeps every test inside it, unless something inside is marked only too', () => {
      const plan = planOf(config, {
        'tests/a.retest.ts': [
          registered('saves', 3, { describes: [block('tasks', 2, true)] }),
          registered('lists', 4, { describes: [block('tasks', 2, true)] }),
          registered('outside', 7),
        ],
        'tests/b.retest.ts': [
          registered('archives', 3, { location: at(3, inB), describes: [block('archive', 2, true, inB)], only: true }),
          registered('restores', 4, { location: at(4, inB), describes: [block('archive', 2, true, inB)] }),
          registered('bulk', 6, { location: at(6, inB), describes: [block('archive', 2, true, inB), block('bulk', 5, undefined, inB)], only: true }),
        ],
      })
      assert.deepEqual(kept(plan), [
        'tests/a.retest.ts > tasks > saves',
        'tests/a.retest.ts > tasks > lists',
        'tests/b.retest.ts > archive > archives',
        'tests/b.retest.ts > archive > bulk > bulk',
      ])
      const narrowed = focusOf(plan)?.narrowed
      assert.deepEqual(narrowed?.only, [at(2), at(2, inB), at(3, inB), at(6, inB)])
      assert.deepEqual([narrowed?.kept, narrowed?.collected], [4, 6])
    })

    test('a refusal names every place only is written, and ends with the reason it is given', () => {
      const plan = planOf(config, {
        'tests/a.retest.ts': [registered('saves', 2, { only: true }), registered('lists', 4, { describes: [block('more', 3, true)] })],
      })
      const narrowed = focusOf(plan)?.narrowed
      assert.ok(narrowed !== undefined)
      const refusal = onlyRefusal(narrowed, 'CI is set: remove test.only, or pass --allow-only to run it anyway.')
      assert.equal(refusal.class, 'usage')
      assert.equal(
        refusal.message,
        'test.only leaves out the rest of the suite, and this run refuses it: tests/a.retest.ts:2, tests/a.retest.ts:3. CI is set: remove test.only, or pass --allow-only to run it anyway.',
      )
      assert.deepEqual(refusal.location, at(2))
    })
  })

  describe('scheduleRun with marks', () => {
    const marked = planOf(config, {
      'tests/a.retest.ts': [
        registered('saves', 2),
        registered('skipped', 4, { skip: true, state: 'signed-in' }),
        registered('lists', 6),
      ],
      'tests/sign-in.retest.ts': [registered('signed-in', 2, { setup: true })],
    })

    test('a skipped test is chosen but runs in no visit, and its setup does not run for it', () => {
      const schedule = scheduleRun(marked, {}, true)
      assert.deepEqual(visits(schedule), ['tests/sign-in.retest.ts: signed-in web=stable', 'tests/a.retest.ts: saves web=stable, lists web=stable'])
      assert.deepEqual(schedule.skipped.map((attempt) => attempt.test.registered.name), ['skipped'])
      assert.equal(schedule.selected, 4, 'the setup was chosen as a test of its own; the skipped test was chosen too')
    })

    test('a setup only a skipped test needs is not scheduled', () => {
      const schedule = scheduleRun(marked, { grep: 'skipped' }, true)
      assert.deepEqual(visits(schedule), [])
      assert.equal(schedule.selected, 1)
    })

    test('the selection filters apply after test.only, and an empty result names test.only', () => {
      const plan = planOf(config, { 'tests/a.retest.ts': [registered('saves', 2, { only: true }), registered('lists', 4)] })
      const focus = focusOf(plan)
      assert.deepEqual(visits(scheduleRun(plan, {}, true, focus)), ['tests/a.retest.ts: saves web=stable'])
      const empty = scheduleRun(plan, { grep: 'lists' }, true, focus)
      assert.equal(empty.selected, 0)
      assert.equal(emptySelectionFailure({ grep: 'lists' }, focus?.narrowed).message, 'No test matches test.only and --grep "lists".')
    })
  })

  describe('locks in a plan', () => {
    test('a lock the config declares is kept, and collection lists it', () => {
      const plan = planOf(config, { 'tests/a.retest.ts': [registered('reads mail', 2, { locks: ['inbox', 'account'] })] })
      const [file] = plan.files
      assert.ok(file?.ok)
      const [planned] = file.tests
      assert.ok(planned !== undefined)
      assert.deepEqual(collectedTest(planned, config).locks, ['inbox', 'account'])
    })

    test('a lock the config does not declare fails its file with a usage failure that names the declared ones', () => {
      const plan = planOf(config, { 'tests/a.retest.ts': [registered('reads mail', 2, { locks: ['inbx'] })] })
      const [file] = plan.files
      assert.ok(file !== undefined && !file.ok)
      assert.equal(file.failure.class, 'usage')
      assert.equal(file.failure.message, `"reads mail": It holds the lock "inbx", which the config does not declare. The config's locks are inbox, account.`)
    })

    test('a config with no locks takes none, and says how to declare one', () => {
      const plan = planOf(configOf({ apps: { web: appWith('stable') } }), { 'tests/a.retest.ts': [registered('reads mail', 2, { locks: ['inbox'] })] })
      const [file] = plan.files
      assert.ok(file !== undefined && !file.ok)
      assert.equal(file.failure.message, `"reads mail": It holds the lock "inbox", and the config declares no locks. Add locks: ["inbox"] to the config.`)
    })

    test('the single-app mode has no config to declare locks in, so any name is held', () => {
      const plan = planOf(collectConfig(undefined), { 'tests/a.retest.ts': [registered('reads mail', 2, { locks: ['inbox'] })] })
      assert.equal(plan.files[0]?.ok, true)
    })

    test('collection lists skip and only, and a test inside a block marked only as only', () => {
      const plan = planOf(config, {
        'tests/a.retest.ts': [registered('skipped', 2, { skip: true }), registered('inside', 4, { describes: [block('focus', 3, true)] })],
      })
      const [file] = plan.files
      assert.ok(file?.ok)
      assert.deepEqual(
        file.tests.map((each) => collectedTest(each, config)).map(({ name, skip, only }) => [name, skip, only]),
        [
          ['skipped', true, undefined],
          ['inside', undefined, true],
        ],
      )
    })
  })
})

describe('outcomes', () => {
  const failed = (kind: Failure['class'], message: string = kind): Failure => ({ class: kind, message })

  function result(status: TestResult['status'], extra: Partial<TestResult> = {}): TestResult {
    return {
      testId: `a.retest.ts > ${status}`,
      name: status,
      file: 'a.retest.ts',
      location: { file: 'a.retest.ts', line: 1, column: 1 },
      attemptId: 'attempt',
      status,
      durationMs: 1,
      assertionCount: 1,
      evidence: [],
      ...extra,
    }
  }

  function file(tests: TestResult[], collection: FileResult['collection'] = 'ok', name = 'a.retest.ts'): FileResult {
    return collection === 'ok' ? { file: name, collection, tests } : { file: name, collection, failure: failed('collection_failed', `${name} cannot load`), tests }
  }

  const facts = { stoppedBy: undefined, runFailures: [], outputFailures: [] }
  const lostEvents = failed('reporting_failed', 'Retest could not write events.jsonl: the disk is full')

  describe('testStatus', () => {
    test('no failure passes; a cleanup failure alone is an error', () => {
      assert.equal(testStatus(undefined), 'passed')
      assert.equal(testStatus(undefined, [failed('cleanup_failed')]), 'error')
    })

    test('our own problems make an error', () => {
      for (const kind of ['session_lost', 'outcome_unknown', 'setup_failed', 'cleanup_failed', 'unsupported', 'interrupted', 'reporting_failed'] as const) {
        assert.equal(testStatus(failed(kind)), 'error', kind)
      }
    })

    test('every other class is a failed test, timeouts included, whatever cleanup did', () => {
      for (const kind of ['check_failed', 'not_found', 'ambiguous', 'not_actionable', 'timeout', 'test_error', 'no_assertions', 'not_awaited', 'concurrent_commands', 'usage', 'collection_failed'] as const) {
        assert.equal(testStatus(failed(kind)), 'failed', kind)
        assert.equal(testStatus(failed(kind), [failed('cleanup_failed')]), 'failed', `${kind} with a cleanup failure`)
      }
    })
  })

  describe('runOutcome', () => {
    test('0 when every test passed', () => {
      assert.deepEqual(runOutcome({ ...facts, files: [file([result('passed'), result('passed')])] }), {
        status: 'passed',
        exitCode: 0,
        complete: true,
        counts: { passed: 2, failed: 0, error: 0, notRun: 0, inconclusive: 0 },
      })
    })

    test('130 or 143 first, whatever else happened', () => {
      const files = [file([result('failed'), result('not_run')])]
      const outcome = runOutcome({ stoppedBy: 'SIGINT', runFailures: [], outputFailures: [lostEvents], files })
      assert.equal(outcome.exitCode, 130)
      assert.equal(outcome.status, 'interrupted')
      assert.equal(outcome.complete, false)
      const terminated = runOutcome({ stoppedBy: 'SIGTERM', runFailures: [], outputFailures: [], files: [file([result('passed')])] })
      assert.deepEqual([terminated.exitCode, terminated.status, terminated.complete], [143, 'interrupted', false])
    })

    test('the signal comes from the abort reason, and any other reason counts as SIGINT', () => {
      const stopped = (reason?: unknown): AbortSignal => {
        const controller = new AbortController()
        controller.abort(reason)
        return controller.signal
      }
      assert.equal(stopSignalOf(stopped('SIGTERM')), 'SIGTERM')
      assert.equal(stopSignalOf(stopped('SIGINT')), 'SIGINT')
      assert.equal(stopSignalOf(stopped()), 'SIGINT')
      assert.equal(stopSignalOf(stopped(new Error('SIGTERM'))), 'SIGINT')
      assert.equal(interruptedExitCode(stopped('SIGTERM')), 143)
      assert.equal(interruptedExitCode(stopped()), 130)
    })

    test("a Failure a caller stopped the run with exits 130, and is the run's own failure, ahead of anything else", () => {
      const reason = failed('interrupted', 'The host stopped the run: its budget ran out.')
      const files = [file([result('passed'), result('error', { failure: reason }), result('not_run', { failure: reason })])]
      const outcome = runOutcome({ stoppedBy: reason, runFailures: [], outputFailures: [], files })
      assert.deepEqual([outcome.exitCode, outcome.status, outcome.complete, outcome.failure], [130, 'interrupted', false, reason])
      const withLostOutput = runOutcome({ stoppedBy: reason, runFailures: [], outputFailures: [lostEvents], files })
      assert.deepEqual(withLostOutput.failure, { ...reason, details: { also: `reporting_failed: ${lostEvents.message}` } })
      const bySignal = runOutcome({ stoppedBy: 'SIGINT', runFailures: [], outputFailures: [], files })
      assert.equal(bySignal.failure, undefined, 'a signal says so in the status alone')
    })

    test('the reason comes from the abort signal: a Failure as it is, SIGTERM, and anything else as SIGINT', () => {
      const reason = failed('setup_failed', 'The host lost its proxy.')
      assert.deepEqual(stopReasonOf(AbortSignal.abort(reason)), reason)
      assert.equal(stopReasonOf(AbortSignal.abort('SIGTERM')), 'SIGTERM')
      assert.equal(stopReasonOf(AbortSignal.abort()), 'SIGINT')
      assert.equal(stopReasonOf(AbortSignal.abort({ class: 'nonsense', message: 'not a failure' })), 'SIGINT')
      assert.deepEqual(interruptionOf(reason), reason)
      assert.deepEqual(interruptionOf('SIGTERM'), { class: 'interrupted', message: 'The run was stopped by SIGTERM.' })
      assert.deepEqual(interruptionOf('SIGINT'), { class: 'interrupted', message: 'The run was interrupted.' })
      assert.deepEqual([stoppedExitCode(reason), interruptedExitCode(AbortSignal.abort(reason))], [130, 130])
    })

    test('2 when nothing trustworthy came out: no tests, every file failing collection, or nothing run', () => {
      assert.equal(runOutcome({ ...facts, files: [] }).exitCode, 2)
      assert.equal(runOutcome({ ...facts, files: [file([], 'failed'), file([], 'failed')] }).exitCode, 2)
      const launchFailed = runOutcome({ ...facts, files: [file([result('not_run', { failure: failed('setup_failed') })])] })
      assert.equal(launchFailed.exitCode, 2)
      assert.equal(launchFailed.status, 'error')
    })

    test('2 when results could not be written, even with a failed test', () => {
      assert.equal(runOutcome({ stoppedBy: undefined, runFailures: [], outputFailures: [lostEvents], files: [file([result('failed')])] }).exitCode, 2)
      assert.equal(runOutcome({ stoppedBy: undefined, runFailures: [], outputFailures: [lostEvents], files: [file([result('passed')])] }).complete, false)
    })

    test('1 once a test failed its checks, even beside errors, tests that did not run and failed collection', () => {
      const outcome = runOutcome({
        ...facts,
        files: [file([result('failed'), result('error'), result('not_run')]), file([], 'failed')],
      })
      assert.equal(outcome.exitCode, 1)
      assert.equal(outcome.status, 'failed')
      assert.equal(outcome.complete, false)
      assert.deepEqual(outcome.counts, { passed: 0, failed: 1, error: 1, notRun: 1, inconclusive: 0 })
    })

    test('a run of failed tests that all reached a verdict is complete', () => {
      const outcome = runOutcome({ ...facts, files: [file([result('failed'), result('passed')])] })
      assert.equal(outcome.exitCode, 1)
      assert.equal(outcome.complete, true)
    })

    test('2 when no test failed but something did not finish cleanly', () => {
      assert.equal(runOutcome({ ...facts, files: [file([result('passed'), result('error')])] }).exitCode, 2)
      assert.equal(runOutcome({ ...facts, files: [file([result('passed'), result('not_run')])] }).exitCode, 2)
      assert.equal(runOutcome({ ...facts, files: [file([result('passed')]), file([], 'failed')] }).exitCode, 2)
      const cleanup = runOutcome({ ...facts, files: [file([result('passed', { cleanupFailures: [failed('cleanup_failed')] })])] })
      assert.equal(cleanup.exitCode, 2)
      assert.equal(cleanup.status, 'error')
    })

    test('a run with every test passed or failed has no failure of its own', () => {
      assert.equal(runOutcome({ ...facts, files: [file([result('failed'), result('passed')])] }).failure, undefined)
      assert.equal(runOutcome({ ...facts, files: [file([result('error'), result('not_run', { failure: failed('test_error') })])] }).failure, undefined)
    })

    test('with nothing selected, the run fails as a usage error', () => {
      assert.deepEqual(runOutcome({ ...facts, files: [] }).failure, {
        class: 'usage',
        message: 'No test files were selected, so no test ran.',
      })
    })

    test('when no test ran, the run fails with the first reason in run order', () => {
      const uncollected = runOutcome({ ...facts, files: [file([], 'failed', 'a.retest.ts'), file([], 'failed', 'b.retest.ts')] })
      assert.deepEqual(uncollected.failure, failed('collection_failed', 'a.retest.ts cannot load'))
      const launch = failed('setup_failed', 'No browser at /opt/chromium.')
      const notLaunched = runOutcome({
        ...facts,
        files: [file([], 'failed', 'a.retest.ts'), file([result('not_run', { failure: launch }), result('not_run', { failure: launch })], 'ok', 'b.retest.ts')],
      })
      assert.deepEqual(notLaunched.failure, failed('collection_failed', 'a.retest.ts cannot load'))
      assert.deepEqual(runOutcome({ ...facts, files: [file([result('not_run', { failure: launch })])] }).failure, launch)
    })

    test('lost output is the run failure, and a second loss is kept beside the first', () => {
      const lostResult = failed('reporting_failed', 'Retest could not write result.json: the disk is full')
      assert.deepEqual(runOutcome({ ...facts, outputFailures: [lostEvents], files: [file([result('passed')])] }).failure, lostEvents)
      const both = runOutcome({ ...facts, outputFailures: [lostEvents, lostResult], files: [file([result('failed')])] }).failure
      assert.deepEqual(both, { ...lostEvents, details: { also: `reporting_failed: ${lostResult.message}` } })
    })

    test('an interrupted run explains itself by its status, unless output was lost', () => {
      assert.equal(runOutcome({ stoppedBy: 'SIGINT', runFailures: [], outputFailures: [], files: [file([], 'failed')] }).failure, undefined)
      assert.deepEqual(runOutcome({ stoppedBy: 'SIGINT', runFailures: [], outputFailures: [lostEvents], files: [] }).failure, lostEvents)
    })

    test('a file whose process failed outside its tests leaves the run incomplete, and is the run failure', () => {
      const thrown = failed('test_error', 'a.retest.ts threw an error while no test was running: Error: late')
      const passed: FileResult = { ...file([result('passed')]), failure: thrown }
      const outcome = runOutcome({ ...facts, files: [passed] })
      assert.deepEqual(
        [outcome.exitCode, outcome.status, outcome.complete, outcome.failure],
        [2, 'error', false, thrown],
      )
      const failing = runOutcome({ ...facts, files: [{ ...file([result('failed')]), failure: thrown }] })
      assert.deepEqual([failing.exitCode, failing.complete], [1, false], 'a failed check still decides the exit code')
      const withLostOutput = runOutcome({ ...facts, outputFailures: [lostEvents], files: [passed] }).failure
      assert.deepEqual(withLostOutput, { ...lostEvents, details: { also: `test_error: ${thrown.message}` } })
    })

    test('counts every status', () => {
      const files = [file([result('passed'), result('failed'), result('error'), result('not_run'), result('inconclusive')])]
      assert.deepEqual(countTests(files), { passed: 1, failed: 1, error: 1, notRun: 1, inconclusive: 1 })
    })
  })
})
