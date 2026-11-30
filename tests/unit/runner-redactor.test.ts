import type { CommandResult } from '../../src/protocol/commands.ts'
import type { RetestEvent } from '../../src/protocol/events.ts'
import type { LocatorRecipe } from '../../src/protocol/locator.ts'
import type { RunResult, TestResult } from '../../src/protocol/result.ts'
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { retestEventSchema } from '../../src/protocol/events.ts'
import { pageTitleLimit, titleReadLimit } from '../../src/protocol/page-facts.ts'
import { runResultSchema } from '../../src/protocol/result.ts'
import { learnedSoFar, Redactor } from '../../src/runner/redactor.ts'

function runResult(fields: Partial<RunResult>): RunResult {
  return {
    schemaVersion: 1,
    runId: 'run',
    retestVersion: '0.0.0',
    startedAt: '',
    finishedAt: '',
    complete: true,
    status: 'passed',
    exitCode: 0,
    durationMs: 0,
    browser: null,
    counts: { passed: 0, failed: 0, error: 0, notRun: 0, inconclusive: 0 },
    files: [],
    ...fields,
  }
}

function taught(values: Record<string, string>): Redactor {
  const redactor = new Redactor()
  for (const [name, value] of Object.entries(values)) redactor.learn(name, value)
  return redactor
}

describe('Redactor', () => {
  test('every value any redactor learns moves the mark a store reads artifacts again by, and nothing else does', () => {
    const redactor = new Redactor()
    const before = learnedSoFar()
    redactor.learn('password', 'hunter2')
    assert.equal(learnedSoFar(), before + 1)
    redactor.learn('password', 'hunter2')
    redactor.learn('password', '')
    redactor.redact('hunter2')
    assert.equal(learnedSoFar(), before + 1, 'a value learned again as it was, an empty one and a redaction are nothing new')
    redactor.learn('token', 'hunter2')
    assert.equal(learnedSoFar(), before + 2, 'a value given another name is written otherwise from then on')
    new Redactor().learn('code', '739104')
    assert.equal(learnedSoFar(), before + 3, 'every redactor of the process counts')
  })

  test('passes text through until it learns a value', () => {
    const redactor = new Redactor()
    assert.equal(redactor.active, false)
    assert.equal(redactor.redact('hunter2 is here'), 'hunter2 is here')
    redactor.learn('password', 'hunter2')
    assert.equal(redactor.active, true)
    assert.equal(redactor.redact('hunter2 is here, hunter2 again'), '{{password}} is here, {{password}} again')
  })

  test('hides the longest value where values overlap, and ignores an empty one', () => {
    const redactor = taught({ short: 'abc', long: 'abcdef', empty: '' })
    assert.equal(redactor.redact('abcdef abc abcd'), '{{long}} {{short}} {{short}}d')
  })

  test('learns values read later, and names a value by its latest secret', () => {
    const redactor = taught({ code: '111' })
    redactor.learn('code', '222')
    redactor.learn('again', '111')
    assert.equal(redactor.redact('111 222'), '{{again}} {{code}}')
  })

  test('never reads its own placeholder as a value, so redacting twice changes nothing', () => {
    const redactor = taught({ password: 'pass' })
    assert.equal(redactor.redact(redactor.redact('pass')), '{{password}}')
  })

  test('hides a value that holds a placeholder rather than keeping the placeholder', () => {
    const redactor = taught({ password: 'pass', tricky: '{{password}}!' })
    assert.equal(redactor.redact('{{password}}! {{password}}'), '{{tricky}} {{password}}')
  })

  test('redacts the free text and the page URL of an event and never an identifier, even one that holds the value', () => {
    const redactor = taught({ password: 'xample' })
    const event: RetestEvent = {
      schemaVersion: 1,
      runId: 'run-xample',
      sequence: 3,
      time: '2026-09-30T12:00:00.000Z',
      elapsedMs: 10,
      origin: 'parent',
      type: 'action.failed',
      testId: 'tests/example.retest.ts > signs in as xample',
      attemptId: 'k3v9q0x2mb',
      variant: { xample: 'xample' },
      variantKey: 'xample=xample',
      stepId: 'step-xample',
      session: 'xample',
      command: 'fill',
      locator: { by: 'testId', value: 'xample-field' },
      pageUrl: 'http://xample.test/xample',
      durationMs: 5,
      location: { file: 'tests/example.retest.ts', line: 4, column: 3 },
      secret: 'xample',
      failure: {
        class: 'not_actionable',
        message: 'The field shows xample.',
        location: { file: 'tests/example.retest.ts', line: 4, column: 3 },
        details: { shown: 'xample', text: { text: 'said xample', truncated: false, length: 11 }, count: 1 },
      },
    }
    const redacted = redactor.redactFields(retestEventSchema, event)
    assert.deepEqual(redacted, {
      ...event,
      pageUrl: 'http://{{password}}.test/{{password}}',
      failure: {
        ...event.failure,
        message: 'The field shows {{password}}.',
        details: { shown: '{{password}}', text: { text: 'said {{password}}', truncated: false, length: 11 }, count: 1 },
      },
    })
  })

  test("redacts what an assertion expected and saw, and its locator's text, and leaves its matcher", () => {
    const redactor = taught({ password: 'hunter2' })
    const event: RetestEvent = {
      schemaVersion: 1,
      runId: 'run',
      sequence: 0,
      time: '',
      elapsedMs: 0,
      origin: 'child',
      type: 'assertion.passed',
      testId: 'tests/a.retest.ts > shows hunter2',
      attemptId: 'a',
      matcher: 'toHaveText',
      locator: { by: 'text', text: 'hunter2' },
      expected: { text: 'hunter2', truncated: false, length: 7 },
      actual: { text: 'hunter2!', truncated: false, length: 8 },
      attempts: 1,
      durationMs: 1,
      judgedBy: 'parent',
    }
    const redacted = redactor.redactFields(retestEventSchema, event)
    assert.equal(redacted.type === 'assertion.passed' ? redacted.testId : undefined, 'tests/a.retest.ts > shows hunter2')
    assert.deepEqual(redacted.type === 'assertion.passed' ? [redacted.locator, redacted.expected?.text, redacted.actual?.text] : [], [
      { by: 'text', text: '{{password}}' },
      '{{password}}',
      '{{password}}!',
    ])
  })

  test("redacts what a look observed, its locator's text, and what a host check saw and looked for, and leaves their counts alone", () => {
    const redactor = taught({ password: 'hunter2' })
    const stamp = { schemaVersion: 1, runId: 'run', sequence: 0, time: '', elapsedMs: 0, origin: 'parent' } as const
    const text = (value: string) => ({ text: value, truncated: false, length: value.length })
    const look: RetestEvent = {
      ...stamp,
      type: 'observation',
      testId: 'tests/a.retest.ts > shows hunter2',
      attemptId: 'a',
      observationId: 'o1',
      locator: { by: 'text', text: 'hunter2' },
      pageUrl: 'http://127.0.0.1:4173/hunter2',
      observed: { count: 1, visible: true, text: text('hunter2'), value: text('is hunter2'), items: [{ text: text('hunter2'), visible: true }], itemsTruncated: false },
      durationMs: 1,
    }
    const checked: RetestEvent = {
      ...stamp,
      type: 'host_check.passed',
      testId: 'tests/a.retest.ts > shows hunter2',
      attemptId: 'a',
      session: 'page',
      check: { kind: 'text', text: 'hunter2' },
      actual: { url: 'http://127.0.0.1:4173/hunter2', found: true },
      attempts: 1,
      timeoutMs: 100,
      durationMs: 1,
    }
    const hidden = text('{{password}}')
    assert.deepEqual(redactor.redactFields(retestEventSchema, look), {
      ...look,
      locator: { by: 'text', text: '{{password}}' },
      pageUrl: 'http://127.0.0.1:4173/{{password}}',
      observed: { count: 1, visible: true, text: { ...hidden, length: 7 }, value: { text: 'is {{password}}', truncated: false, length: 10 }, items: [{ text: { ...hidden, length: 7 }, visible: true }], itemsTruncated: false },
    })
    assert.deepEqual(redactor.redactFields(retestEventSchema, checked), {
      ...checked,
      check: { kind: 'text', text: '{{password}}' },
      actual: { url: 'http://127.0.0.1:4173/{{password}}', found: true },
    })
  })

  // A host writes a text check's text itself, and may put a secret in it by mistake.
  test("redacts a text host check's text wherever it is recorded: its events, run.started and the result", () => {
    const redactor = taught({ password: 'hunter2' })
    const stamp = { schemaVersion: 1, runId: 'run', sequence: 0, time: '', elapsedMs: 0, origin: 'parent' } as const
    const scope = { testId: 'tests/a.retest.ts > signs in', attemptId: 'a' }
    const check = { kind: 'text', name: 'greets the user', text: 'Welcome hunter2', ignoreCase: true } as const
    const hidden = { ...check, text: 'Welcome {{password}}' }
    const address = { kind: 'address', origin: 'http://127.0.0.1:4173', path: '/done' } as const
    const failure = { class: 'host_check_failed', message: 'The page does not show "Welcome hunter2".' } as const
    const failed: RetestEvent = {
      ...stamp,
      ...scope,
      type: 'host_check.failed',
      session: 'web',
      check,
      actual: { url: 'http://127.0.0.1:4173/done', found: false },
      attempts: 2,
      timeoutMs: 100,
      durationMs: 100,
      failure,
    }
    assert.deepEqual(redactor.redactFields(retestEventSchema, failed), {
      ...failed,
      check: hidden,
      failure: { ...failure, message: 'The page does not show "Welcome {{password}}".' },
    })
    const run: RetestEvent = {
      ...stamp,
      type: 'run.started',
      retestVersion: '0.0.0',
      node: 'v24',
      platform: 'darwin-arm64',
      rootDir: '/work',
      files: ['tests/a.retest.ts'],
      options: { timeouts: { collection: 1, setup: 1, action: 1, navigation: 1, assertion: 1, test: 1, cleanup: 1 }, reporter: 'human', hostChecks: { 'tests/a.retest.ts': [address, check] } },
    }
    const recorded = redactor.redactFields(retestEventSchema, run)
    assert.deepEqual(recorded.type === 'run.started' ? recorded.options.hostChecks : undefined, { 'tests/a.retest.ts': [address, hidden] })
    const tested: TestResult = {
      ...scope,
      name: 'signs in',
      file: 'tests/a.retest.ts',
      location: { file: 'tests/a.retest.ts', line: 1, column: 1 },
      status: 'failed',
      durationMs: 1,
      assertionCount: 1,
      failure,
      evidence: [],
      hostChecks: [
        { check: address, app: 'web', status: 'passed' },
        { check, app: 'web', status: 'failed', failure },
        { check, app: 'web', status: 'not_run' },
      ],
    }
    const result = redactor.redactFields(runResultSchema, runResult({ files: [{ file: 'tests/a.retest.ts', collection: 'ok', tests: [tested] }] }))
    assert.deepEqual(
      result.files[0]?.tests[0]?.hostChecks?.map((entry) => entry.check),
      [address, hidden, hidden],
    )
  })

  // A host holds the run's secrets and writes every field of a check, so a token in a path or a name is as likely
  // as one in the text.
  test("redacts a check's name and path too, wherever a check is recorded", () => {
    const redactor = taught({ token: 'c0rr3ct-h0rse' })
    const stamp = { schemaVersion: 1, runId: 'run', sequence: 0, time: '', elapsedMs: 0, origin: 'parent' } as const
    const scope = { testId: 'tests/a.retest.ts > resets', attemptId: 'a', session: 'web' }
    const checks = [
      { kind: 'address', name: 'reset link c0rr3ct-h0rse', origin: 'http://127.0.0.1:4173', path: '/reset/c0rr3ct-h0rse' },
      { kind: 'address', origin: 'http://127.0.0.1:4173', path: { pattern: '^/reset/c0rr3ct-h0rse$', flags: 'i' } },
      { kind: 'text', name: 'c0rr3ct-h0rse', text: 'Password for c0rr3ct-h0rse' },
    ] as const
    const hidden = [
      { kind: 'address', name: 'reset link {{token}}', origin: 'http://127.0.0.1:4173', path: '/reset/{{token}}' },
      { kind: 'address', origin: 'http://127.0.0.1:4173', path: { pattern: '^/reset/{{token}}$', flags: 'i' } },
      { kind: 'text', name: '{{token}}', text: 'Password for {{token}}' },
    ]
    const events: RetestEvent[] = checks.map((check) => ({
      ...stamp,
      ...scope,
      type: 'host_check.passed',
      check,
      actual: { url: 'http://127.0.0.1:4173/reset/c0rr3ct-h0rse', ...(check.kind === 'text' ? { found: true } : {}) },
      attempts: 1,
      timeoutMs: 300,
      durationMs: 1,
    }))
    const redacted = events.map((event) => redactor.redactFields(retestEventSchema, event))
    assert.deepEqual(
      redacted.map((event) => (event.type === 'host_check.passed' ? [event.check, event.actual.url] : [])),
      hidden.map((check) => [check, 'http://127.0.0.1:4173/reset/{{token}}']),
    )
    const run: RetestEvent = {
      ...stamp,
      type: 'run.started',
      retestVersion: '0.0.0',
      node: 'v24',
      platform: 'darwin-arm64',
      rootDir: '/work',
      files: ['tests/a.retest.ts'],
      options: { timeouts: { collection: 1, setup: 1, action: 1, navigation: 1, assertion: 1, test: 1, cleanup: 1 }, reporter: 'human', hostChecks: { 'tests/a.retest.ts': [...checks] } },
    }
    const recorded = redactor.redactFields(retestEventSchema, run)
    assert.deepEqual(recorded.type === 'run.started' ? recorded.options.hostChecks : undefined, { 'tests/a.retest.ts': hidden })
    const named: RetestEvent = { ...stamp, type: 'test.started', ...scope, name: 'resets c0rr3ct-h0rse', file: 'tests/a.retest.ts', location: { file: 'tests/a.retest.ts', line: 1, column: 1 } }
    assert.deepEqual(redactor.redactFields(retestEventSchema, named), named, "a test's name is an identifier")
  })

  // A locator's text and name are matched against the page's own text, so a test could have copied a value into one.
  test("redacts a locator's text and name wherever a locator is recorded, and leaves a test id and every other name alone", () => {
    const redactor = taught({ password: 'hunter2' })
    const stamp = { schemaVersion: 1, runId: 'run', sequence: 0, time: '', elapsedMs: 0, origin: 'parent' } as const
    const scope = { testId: 'tests/a.retest.ts > hunter2', attemptId: 'a', session: 'page' }
    const locators = [
      [{ by: 'text', text: 'Signed in as hunter2' }, { by: 'text', text: 'Signed in as {{password}}' }],
      [{ by: 'label', text: 'hunter2', exact: false }, { by: 'label', text: '{{password}}', exact: false }],
      [{ by: 'role', role: 'button', name: 'Forget hunter2' }, { by: 'role', role: 'button', name: 'Forget {{password}}' }],
      [{ by: 'testId', value: 'hunter2' }, { by: 'testId', value: 'hunter2' }],
    ] as const
    for (const [locator, hidden] of locators) {
      const failed: RetestEvent = { ...stamp, ...scope, type: 'action.failed', command: 'click', locator, durationMs: 1, failure: { class: 'usage', message: 'refused' } }
      const redacted = redactor.redactFields(retestEventSchema, failed)
      assert.deepEqual(redacted.type === 'action.failed' ? redacted.locator : undefined, hidden)
      const asserted: RetestEvent = { ...stamp, ...scope, type: 'assertion.failed', matcher: 'toBeVisible', locator, expected: null, actual: null, attempts: 1, durationMs: 1, failure: { class: 'check_failed', message: 'hidden' } }
      const judged = redactor.redactFields(retestEventSchema, asserted)
      assert.deepEqual(judged.type === 'assertion.failed' ? judged.locator : undefined, hidden)
    }
    const step: RetestEvent = { ...stamp, ...scope, type: 'step.started', stepId: 'step-1', name: 'types hunter2' }
    assert.deepEqual(redactor.redactFields(retestEventSchema, step), step, "a step's name is an identifier")
  })

  test('says whether text holds a whole value it knows, as a locator compares text: whitespace read as one space, and in any case when not exact', () => {
    const redactor = taught({ password: 'hunter2', phrase: 'correct  horse' })
    assert.equal(redactor.holdsValue('Signed in as hunter2', true), true)
    assert.equal(redactor.holdsValue('Signed in as HUNTER2', true), false, 'an exact text is compared case and all')
    assert.equal(redactor.holdsValue('Signed in as HUNTER2', false), true)
    assert.equal(redactor.holdsValue('my correct\n horse battery', true), true, 'whitespace is read as one space on both sides')
    assert.equal(redactor.holdsValue('hunt', false), false, 'part of a value is not the value')
    assert.equal(redactor.holdsValue('Signed in', false), false)
    assert.equal(new Redactor().holdsValue('hunter2', false), false, 'nothing is held before a value is known')
    assert.equal(taught({ blank: '    ' }).holdsValue('any text', false), false, 'a value of whitespace alone holds nothing to match')
  })

  test('redacts the page text an answer carries to the test process, and nothing else in it', () => {
    const redactor = taught({ password: 'hunter2' })
    const observed: CommandResult = {
      ok: true,
      kind: 'observe',
      observation: {
        count: 2,
        visible: null,
        text: null,
        value: null,
        checked: null,
        enabled: null,
        items: [{ text: 'hunter2', visible: true }, { text: 'plain', visible: false }],
        itemsTruncated: false,
      },
    }
    assert.ok(observed.ok && observed.kind === 'observe')
    assert.deepEqual(redactor.redactCommandResult(observed), {
      ...observed,
      observation: { ...observed.observation, items: [{ text: '{{password}}', visible: true }, { text: 'plain', visible: false }] },
    })
    const single: CommandResult = {
      ok: true,
      kind: 'observe',
      observation: { count: 1, visible: true, text: 'is hunter2', value: 'hunter2', checked: null, enabled: true, items: [], itemsTruncated: false },
    }
    const redacted = redactor.redactCommandResult(single)
    assert.deepEqual(redacted.ok && redacted.kind === 'observe' ? [redacted.observation.text, redacted.observation.value] : [], ['is {{password}}', '{{password}}'])
    const moved: CommandResult = { ok: true, kind: 'goto', url: 'http://127.0.0.1/echo/hunter2' }
    assert.deepEqual(redactor.redactCommandResult(moved), { ...moved, url: 'http://127.0.0.1/echo/{{password}}' })
    assert.deepEqual(redactor.redactCommandResult({ ok: false, failure: { class: 'timeout', message: 'hunter2 was slow' } }), {
      ok: false,
      failure: { class: 'timeout', message: '{{password}} was slow' },
    })
  })

  test('redacts a result’s failures and leaves its files, ids, names and evidence paths', () => {
    const redactor = taught({ password: 'xample' })
    const result = runResult({
      failure: { class: 'usage', message: 'xample failed' },
      files: [
        {
          file: 'tests/example.retest.ts',
          collection: 'ok',
          tests: [
            {
              testId: 'tests/example.retest.ts > xample',
              name: 'xample',
              file: 'tests/example.retest.ts',
              location: { file: 'tests/example.retest.ts', line: 1, column: 1 },
              describePath: ['xample'],
              attemptId: 'a',
              status: 'failed',
              durationMs: 1,
              assertionCount: 1,
              failure: { class: 'check_failed', message: 'saw xample' },
              cleanupFailures: [{ class: 'cleanup_failed', message: 'xample stayed' }],
              evidence: [{ kind: 'screenshot', path: 'artifacts/xample-failure.png', app: 'xample' }],
            },
          ],
        },
      ],
    })
    const redacted = redactor.redactFields(runResultSchema, result)
    const [test] = redacted.files[0]?.tests ?? []
    assert.equal(redacted.failure?.message, '{{password}} failed')
    assert.deepEqual([test?.testId, test?.name, test?.describePath, test?.evidence], [
      'tests/example.retest.ts > xample',
      'xample',
      ['xample'],
      [{ kind: 'screenshot', path: 'artifacts/xample-failure.png', app: 'xample' }],
    ])
    assert.deepEqual([test?.failure?.message, test?.cleanupFailures?.[0]?.message], ['saw {{password}}', '{{password}} stayed'])
  })

  // Found by the milestone 2 verification: a page that put the value in its address wrote it percent-encoded, and
  // the redactor knew only the value as typed.
  test('hides a value in every form a URL gives it, and never a look-alike that decodes to something else', () => {
    const redactor = taught({ password: "it's a p@ss word/2" })
    const cases = [
      ["it's a p@ss word/2", 'the value as typed'],
      ["it's%20a%20p%40ss%20word%2F2", 'encodeURIComponent'],
      ["it's%20a%20p@ss%20word/2", 'encodeURI, and the URL standard writing a path'],
      ['it%27s+a+p%40ss+word%2F2', 'a form submission'],
      ["it%27s%20a%20p@ss%20word/2", "the URL standard writing a query, where ' is encoded"],
      ["it's%20a%20p@ss%20word/2#", 'a fragment, which encodes the space only'],
      ["it's%20a%20p%40ss%20word%2f2", 'lowercase hex'],
    ] as const
    for (const [written, how] of cases) {
      assert.equal(redactor.redact(`at ${written} here`), `at {{password}}${written.endsWith('#') ? '#' : ''} here`, how)
    }
    assert.equal(redactor.redact("it's a p@ss word/3 and it%27s+a+p%40ss+word%2F3"), "it's a p@ss word/3 and it%27s+a+p%40ss+word%2F3", 'another value stays')
    assert.equal(taught({ token: 'abcd-1234_ok' }).redact('abcd-1234_ok abcd%2D1234_ok'), '{{token}} abcd%2D1234_ok', 'only the forms a URL writes')
  })

  test('hides a value written into an address, in the navigation event, the page URL of an action and a check, and the addresses of apps', () => {
    const redactor = taught({ password: 'correct horse' })
    const stamp = { schemaVersion: 1, runId: 'run', sequence: 0, time: '', elapsedMs: 0, origin: 'parent' } as const
    const scope = { testId: 'tests/a.retest.ts > shows the path', attemptId: 'a' }
    const moved: RetestEvent = { ...stamp, type: 'navigation', ...scope, url: 'http://127.0.0.1:4173/echo/correct%20horse' }
    const acted: RetestEvent = { ...stamp, type: 'action.completed', ...scope, command: 'click', pageUrl: 'http://127.0.0.1:4173/echo/correct%20horse', durationMs: 1 }
    const checked: RetestEvent = {
      ...stamp,
      origin: 'child',
      type: 'assertion.passed',
      ...scope,
      matcher: 'toHaveText',
      expected: null,
      actual: null,
      attempts: 1,
      durationMs: 1,
      pageUrl: 'http://127.0.0.1:4173/echo/correct+horse',
      judgedBy: 'parent',
    }
    const started: RetestEvent = { ...stamp, type: 'app.started', app: 'web', ready: 'http://127.0.0.1:3000/?token=correct%20horse', pid: 1, durationMs: 1 }
    const redacted = [moved, acted, checked, started].map((event) => redactor.redactFields(retestEventSchema, event))
    assert.deepEqual(
      redacted.map((event) => ('url' in event ? event.url : 'pageUrl' in event ? event.pageUrl : 'ready' in event ? event.ready : undefined)),
      ['http://127.0.0.1:4173/echo/{{password}}', 'http://127.0.0.1:4173/echo/{{password}}', 'http://127.0.0.1:4173/echo/{{password}}', 'http://127.0.0.1:3000/?token={{password}}'],
    )
    const run: RetestEvent = {
      ...stamp,
      type: 'run.started',
      retestVersion: '0.0.0',
      node: 'v24',
      platform: 'darwin-arm64',
      rootDir: '/work',
      files: ['tests/a.retest.ts'],
      options: { baseUrls: { web: 'http://correct%20horse@127.0.0.1:4173/' }, timeouts: { collection: 1, setup: 1, action: 1, navigation: 1, assertion: 1, test: 1, cleanup: 1 }, reporter: 'human' },
    }
    const recorded = redactor.redactFields(retestEventSchema, run)
    assert.deepEqual(recorded.type === 'run.started' ? recorded.options.baseUrls : undefined, { web: 'http://{{password}}@127.0.0.1:4173/' })
  })

  test('redacts every page title an event records: a navigation, an action, a look, an assertion and a host check', () => {
    const redactor = taught({ password: 'hunter2' })
    const stamp = { schemaVersion: 1, runId: 'run', sequence: 0, time: '', elapsedMs: 0, origin: 'parent' } as const
    const scope = { testId: 'tests/a.retest.ts > hunter2', attemptId: 'a', session: 'page' }
    const title = 'Signed in as hunter2'
    const events: RetestEvent[] = [
      { ...stamp, type: 'navigation', ...scope, url: 'http://127.0.0.1:4173/', title, cause: 'action' },
      { ...stamp, type: 'action.completed', ...scope, command: 'click', pageUrl: 'http://127.0.0.1:4173/', pageTitle: title, durationMs: 1 },
      {
        ...stamp,
        type: 'observation',
        ...scope,
        observationId: 'o1',
        locator: { by: 'text', text: 'hunter2' },
        pageTitle: title,
        observed: { count: 0, visible: null, text: null, value: null, items: [], itemsTruncated: false },
        durationMs: 1,
      },
      { ...stamp, type: 'assertion.failed', ...scope, matcher: 'toBeVisible', expected: null, actual: null, pageTitle: title, attempts: 1, durationMs: 1, failure: { class: 'check_failed', message: 'hidden' } },
      {
        ...stamp,
        type: 'host_check.passed',
        ...scope,
        check: { kind: 'address', origin: 'http://127.0.0.1:4173' },
        actual: { url: 'http://127.0.0.1:4173/', title },
        attempts: 1,
        timeoutMs: 300,
        durationMs: 1,
      },
    ]
    const redacted = events.map((event) => redactor.redactFields(retestEventSchema, event))
    const titles = redacted.map((event) => ('title' in event ? event.title : 'pageTitle' in event ? event.pageTitle : 'actual' in event && event.actual !== null && 'url' in event.actual ? event.actual.title : undefined))
    assert.deepEqual(titles, Array(5).fill('Signed in as {{password}}'))
    assert.equal(redacted[0]?.type === 'navigation' ? redacted[0].testId : undefined, scope.testId, 'an id stays as it is')
  })

  test('tells the test process the page each command went to, with its address and title redacted', () => {
    const redactor = taught({ password: 'hunter2' })
    const page = { url: 'http://127.0.0.1:4173/hunter2', title: 'Signed in as hunter2' }
    const shown = { url: 'http://127.0.0.1:4173/{{password}}', title: 'Signed in as {{password}}' }
    const results: CommandResult[] = [
      { ok: true, kind: 'goto', url: page.url, page },
      { ok: true, kind: 'click', page },
      { ok: true, kind: 'select', changed: true, page },
      { ok: true, kind: 'check', changed: false, via: 'label', page },
      { ok: true, kind: 'observe', observation: { count: 0, visible: null, text: null, value: null, checked: null, enabled: null, items: [], itemsTruncated: false }, page },
      { ok: true, kind: 'reload', url: page.url, page },
      { ok: true, kind: 'hover', page },
    ]
    for (const result of results) {
      const redacted = redactor.redactCommandResult(result)
      assert.deepEqual(redacted, { ...result, ...(result.ok && (result.kind === 'goto' || result.kind === 'reload') ? { url: shown.url } : {}), page: shown })
    }
    assert.deepEqual(redactor.redactCommandResult({ ok: true, kind: 'scroll', page: { url: 'http://127.0.0.1:4173/' } }), {
      ok: true,
      kind: 'scroll',
      page: { url: 'http://127.0.0.1:4173/' },
    })
  })

  test('a look at the page has its address, title and base URL redacted, and a title that cleans to nothing reads as empty', () => {
    const redactor = taught({ password: 'hunter2' })
    const look: CommandResult = {
      ok: true,
      kind: 'observePage',
      observation: { url: 'http://127.0.0.1:4173/hunter2', title: '  Hi hunter2 ' },
      baseUrl: 'http://127.0.0.1:4173/hunter2/',
      page: { url: 'http://127.0.0.1:4173/hunter2', title: '  Hi hunter2 ' },
    }
    assert.deepEqual(redactor.redactCommandResult(look), {
      ok: true,
      kind: 'observePage',
      observation: { url: 'http://127.0.0.1:4173/{{password}}', title: 'Hi {{password}}', hidden: ['url', 'title'] },
      baseUrl: 'http://127.0.0.1:4173/{{password}}/',
      page: { url: 'http://127.0.0.1:4173/{{password}}', title: 'Hi {{password}}' },
    })
    const blank = redactor.redactCommandResult({ ok: true, kind: 'observePage', observation: { url: null, title: '\u0007 ' } })
    assert.deepEqual(blank.ok && blank.kind === 'observePage' ? blank.observation : undefined, { url: null, title: '' })
    const unread = redactor.redactCommandResult({ ok: true, kind: 'observePage', observation: { url: 'http://127.0.0.1:4173/', title: null } })
    assert.deepEqual(unread.ok && unread.kind === 'observePage' ? unread.observation.title : undefined, null, 'a title not read stays unread')
  })

  test("a locator's CSS selector and pattern are free text in every step, and a test id is not", () => {
    const redactor = taught({ password: 'hunter2' })
    const locator: LocatorRecipe = {
      by: 'css',
      selector: 'input[value="hunter2"]',
      within: [
        { by: 'role', role: 'dialog', name: { pattern: 'for hunter2', flags: 'i' } },
        { by: 'testId', value: 'hunter2' },
      ],
    }
    const event: RetestEvent = { schemaVersion: 1, runId: 'run', sequence: 0, time: '', elapsedMs: 0, origin: 'parent', type: 'action.completed', testId: 't', attemptId: 'a', command: 'click', locator, durationMs: 1 }
    const redacted = redactor.redactFields(retestEventSchema, event)
    assert.deepEqual(redacted.type === 'action.completed' ? redacted.locator : undefined, {
      by: 'css',
      selector: 'input[value="{{password}}"]',
      within: [
        { by: 'role', role: 'dialog', name: { pattern: 'for {{password}}', flags: 'i' } },
        { by: 'testId', value: 'hunter2' },
      ],
    })
  })

  test("phase D's locator texts are free text in every step and in every locator a step holds: a description, alt text, a title, XPath and a filter's text", () => {
    const redactor = taught({ password: 'hunter2' })
    const locator: LocatorRecipe = {
      by: 'or',
      locator: [{ by: 'title', text: 'hunter2' }],
      within: [
        { by: 'role', role: 'button', description: 'for hunter2', level: 2 },
        { by: 'xpath', selector: '//li[text()="hunter2"]' },
        { by: 'filter', has: [{ by: 'altText', text: 'hunter2 logo' }, { by: 'testId', value: 'hunter2' }], hasText: 'hunter2', hasNotText: { pattern: 'hunter2$', flags: '' } },
        { by: 'pick', pick: 1 },
      ],
    }
    const event: RetestEvent = { schemaVersion: 1, runId: 'run', sequence: 0, time: '', elapsedMs: 0, origin: 'parent', type: 'action.completed', testId: 't', attemptId: 'a', command: 'click', locator, durationMs: 1 }
    const redacted = redactor.redactFields(retestEventSchema, event)
    assert.deepEqual(redacted.type === 'action.completed' ? redacted.locator : undefined, {
      by: 'or',
      locator: [{ by: 'title', text: '{{password}}' }],
      within: [
        { by: 'role', role: 'button', description: 'for {{password}}', level: 2 },
        { by: 'xpath', selector: '//li[text()="{{password}}"]' },
        {
          by: 'filter',
          has: [{ by: 'altText', text: '{{password}} logo' }, { by: 'testId', value: 'hunter2' }],
          hasText: '{{password}}',
          hasNotText: { pattern: '{{password}}$', flags: '' },
        },
        { by: 'pick', pick: 1 },
      ],
    })
  })

  // The browser hands a title over long, and the parent cuts it to the length it records only once it is redacted.
  test('redacts a title before it cuts it, so a value that runs across the cut is hidden whole', () => {
    const redactor = taught({ password: 'hunter2' })
    const kept = 'a'.repeat(pageTitleLimit - 5)
    const spanning = `${kept}hunter2 signed in`
    assert.equal(redactor.redactTitle(spanning), `${kept}{{pas`)
    assert.equal(redactor.redactTitle(`${'a'.repeat(pageTitleLimit - 1)}hunter2`), `${'a'.repeat(pageTitleLimit - 1)}{`)
    const navigation: RetestEvent = { schemaVersion: 1, runId: 'run', sequence: 0, time: '', elapsedMs: 0, origin: 'parent', type: 'navigation', testId: 't', attemptId: 'a', url: 'http://127.0.0.1:4173/', title: spanning }
    const redacted = redactor.redactFields(retestEventSchema, navigation)
    assert.equal(redacted.type === 'navigation' ? redacted.title : undefined, `${kept}{{pas`)
    const answer = redactor.redactCommandResult({ ok: true, kind: 'click', page: { url: 'http://127.0.0.1:4173/', title: spanning } })
    assert.equal(answer.ok ? answer.page?.title : undefined, `${kept}{{pas`)
    assert.ok(![JSON.stringify(redacted), JSON.stringify(answer)].some((text) => text.includes('hunte')), 'no part of the value is left')
  })

  test('a value that starts after the cut is gone with the rest, and a title is never longer than the limit, even once a placeholder is longer than its value', () => {
    const redactor = taught({ password: 'hunter2' })
    assert.equal(redactor.redactTitle(`${'a'.repeat(pageTitleLimit + 5)} hunter2`), 'a'.repeat(pageTitleLimit))
    const redacted = redactor.redactTitle(`${'a'.repeat(pageTitleLimit - 20)}hunter2${'b'.repeat(30)}`)
    assert.equal(redacted, `${'a'.repeat(pageTitleLimit - 20)}{{password}}${'b'.repeat(8)}`)
    assert.equal(redacted.length, pageTitleLimit)
    assert.equal(redactor.redactTitle('Welcome back, hunt'), 'Welcome back, hunt', 'a short title ending in the start of a value is its own text')
  })

  // The browser hands a title over as the page has it. The parent hides each value in it before it cleans and cuts it,
  // and again after, since cleaning joins the text around a control character.
  test('cleans a title only once it is redacted, so a value with an edge space or a control character in it is hidden whole', () => {
    const edged = taught({ password: 'pass word ' })
    assert.equal(edged.redactTitle('  Signed in as pass word '), 'Signed in as {{password}}')
    const tabbed = taught({ password: 'pass\tword' })
    assert.equal(tabbed.redactTitle('Signed in as pass\tword'), 'Signed in as {{password}}')
  })

  test('hides a value that a control character in the page split, once cleaning joins it again', () => {
    const redactor = taught({ password: 'hunter2' })
    assert.equal(redactor.redactTitle('Signed in as hun\u0007ter2\u001b'), 'Signed in as {{password}}')
  })

  test('a title that cleans to nothing is none, and an event leaves it out', () => {
    const redactor = new Redactor()
    assert.equal(redactor.redactTitle(' \u0007 '), undefined)
    const navigation: RetestEvent = { schemaVersion: 1, runId: 'run', sequence: 0, time: '', elapsedMs: 0, origin: 'parent', type: 'navigation', testId: 't', attemptId: 'a', url: 'http://127.0.0.1:4173/', title: ' \u0007 ', cause: 'page' }
    const { title: _title, ...untitled } = navigation
    assert.deepEqual(redactor.redactFields(retestEventSchema, navigation), untitled)
    assert.deepEqual(redactor.redactCommandResult({ ok: true, kind: 'click', page: { url: 'http://127.0.0.1:4173/', title: '   ' } }), { ok: true, kind: 'click', page: { url: 'http://127.0.0.1:4173/' } })
  })

  // A page that repeats a long value in its title shrinks it to placeholders. A title as long as the browser hands
  // over may have been cut there, inside a value, and that part is dropped rather than shown.
  test('drops the start of a value at the end of a title the browser cut, however far redaction shrinks the rest', () => {
    const value = `S${'e'.repeat(2047)}`
    const redactor = taught({ s: value })
    const handed = `${value.repeat(31)}${value.slice(0, 2047)}`
    assert.equal(handed.length, titleReadLimit - 1)
    assert.equal(redactor.redactTitle(handed), '{{s}}'.repeat(31))
  })

  test('cuts a long title even while it knows no secret, and leaves a value with nothing to change as it was', () => {
    const redactor = new Redactor()
    const long = 'x'.repeat(pageTitleLimit + 100)
    assert.equal(redactor.redactTitle(long), 'x'.repeat(pageTitleLimit))
    const navigation: RetestEvent = { schemaVersion: 1, runId: 'run', sequence: 0, time: '', elapsedMs: 0, origin: 'parent', type: 'navigation', testId: 't', attemptId: 'a', url: 'http://127.0.0.1:4173/', title: long }
    const cut = redactor.redactFields(retestEventSchema, navigation)
    assert.deepEqual(cut, { ...navigation, title: 'x'.repeat(pageTitleLimit) })
    const short = { ...navigation, title: 'Tasks' }
    assert.equal(redactor.redactFields(retestEventSchema, short), short)
    assert.deepEqual(redactor.redactCommandResult({ ok: true, kind: 'click', page: { url: 'http://127.0.0.1:4173/', title: long } }), {
      ok: true,
      kind: 'click',
      page: { url: 'http://127.0.0.1:4173/', title: 'x'.repeat(pageTitleLimit) },
    })
  })

  test('returns the same value while it knows no secret', () => {
    const result = runResult({})
    assert.equal(new Redactor().redactFields(runResultSchema, result), result)
    const failure = { class: 'timeout' as const, message: 'slow' }
    assert.equal(new Redactor().redactFailure(failure), failure)
  })
})

describe('a look at the page', () => {
  test('is redacted whole and its title cleaned but not cut, and each part with a placeholder is named hidden', () => {
    const redactor = new Redactor()
    redactor.learn('token', 'tok-5512')
    const long = 'Report '.repeat(100)
    assert.deepEqual(redactor.redactPageLook({ url: 'https://app.test/reset?token=tok-5512#top', title: ` ${long}\u0007 ` }), {
      url: 'https://app.test/reset?token={{token}}#top',
      title: long.trim(),
      hidden: ['url'],
    })
    assert.deepEqual(redactor.redactPageLook({ url: null, title: null }), { url: null, title: null })
    assert.deepEqual(redactor.redactPageLook({ url: 'https://app.test/', title: '\u0007' }), { url: 'https://app.test/', title: '' })
  })

  test('a part the page held more of keeps back a tail that may begin a value, and stays named cut', () => {
    const redactor = new Redactor()
    redactor.learn('token', 'tok-5512')
    const look = redactor.redactPageLook({ url: 'https://app.test/?a=tok-55', title: 'Hi tok-5', cut: ['url', 'title'] })
    assert.deepEqual(look, { url: 'https://app.test/?a=', title: 'Hi', cut: ['url', 'title'] })
  })
})

describe('RedactedStream', () => {
  test('a reader cut masks an unfinished known prefix and does not change natural EOF behavior', () => {
    const stream = taught({ password: 'hunter2' }).stream()
    assert.equal(stream.write('safe hunt'), 'safe ')
    assert.equal(stream.cut(), '')
    assert.equal(stream.cut(), '')
    const natural = taught({ password: 'hunter2' }).stream()
    assert.equal(natural.write('safe hunt'), 'safe ')
    assert.equal(natural.end(), 'hunt')
  })

  test('a reader cut keeps a complete value redacted and ordinary text intact', () => {
    const stream = taught({ password: 'hunter2' }).stream()
    assert.equal(stream.write('hunter2 safe tail'), '{{password}} safe tail')
    assert.equal(stream.cut(), '')
  })

  test('holds back a chunk that ends partway into a value until the next chunk says', () => {
    const stream = taught({ password: 'hunter2' }).stream()
    assert.equal(stream.write('log in with hun'), 'log in with ')
    assert.equal(stream.write('ter2 now'), '{{password}} now')
    assert.equal(stream.end(), '')
  })

  test('lets a held tail go once it turns out not to be a value, and gives what is left at the end', () => {
    const stream = taught({ password: 'hunter2' }).stream()
    assert.equal(stream.write('a hun'), 'a ')
    assert.equal(stream.write('dred'), 'hundred')
    assert.equal(stream.write(' hunt'), ' ')
    assert.equal(stream.end(), 'hunt')
  })

  test('finds a value cut across many chunks, and the longer of two that share a start', () => {
    const stream = taught({ short: 'ab', long: 'abcd' }).stream()
    const written = ['a', 'b', 'c', 'd', ' a', 'b!'].map((chunk) => stream.write(chunk)).join('') + stream.end()
    assert.equal(written, '{{long}} {{short}}!')
  })

  test('passes chunks straight through when no value is known', () => {
    const stream = new Redactor().stream()
    assert.equal(stream.write('hun'), 'hun')
    assert.equal(stream.end(), '')
  })
})
