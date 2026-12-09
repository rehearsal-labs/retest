import type { LoadedConfig, LoadedSecret } from '../../src/config/loaded.ts'
import type { CommandResult } from '../../src/protocol/commands.ts'
import type { RetestEvent } from '../../src/protocol/events.ts'
import type { LocatorRecipe } from '../../src/protocol/locator.ts'
import type { RunResult, TestResult } from '../../src/protocol/result.ts'
import type { ResolvedSecret } from '../../src/runner/contract.ts'
import type { FillContext, SecretFill } from '../../src/runner/secrets.ts'
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { retestEventSchema } from '../../src/protocol/events.ts'
import { failure } from '../../src/protocol/failures.ts'
import { locatorCheck } from '../../src/protocol/locator-checks.ts'
import { pageTitleLimit, titleReadLimit } from '../../src/protocol/page-facts.ts'
import { runResultSchema } from '../../src/protocol/result.ts'
import { learnedSoFar, Redactor } from '../../src/runner/redactor.ts'
import { resolveSecrets, SecretFiller, secretValuesProblem, secretVariables } from '../../src/runner/secrets.ts'

describe('redaction', () => {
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
        locator: { by: 'testId', value: '{{password}}-field' },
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
      const checkFailure = { class: 'host_check_failed', message: 'The page does not show "Welcome hunter2".' } as const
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
        failure: checkFailure,
      }
      assert.deepEqual(redactor.redactFields(retestEventSchema, failed), {
        ...failed,
        check: hidden,
        failure: { ...checkFailure, message: 'The page does not show "Welcome {{password}}".' },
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
        failure: checkFailure,
        evidence: [],
        hostChecks: [
          { check: address, app: 'web', status: 'passed' },
          { check, app: 'web', status: 'failed', failure: checkFailure },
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

    // A locator's text, name and test id are matched against the page's own text, so a test could have copied a value into one.
    test("redacts a locator's text, name and test id wherever a locator is recorded, a step's name and a download's names, and leaves every other name alone", () => {
      const redactor = taught({ password: 'hunter2' })
      const stamp = { schemaVersion: 1, runId: 'run', sequence: 0, time: '', elapsedMs: 0, origin: 'parent' } as const
      const scope = { testId: 'tests/a.retest.ts > hunter2', attemptId: 'a', session: 'page' }
      const locators = [
        [{ by: 'text', text: 'Signed in as hunter2' }, { by: 'text', text: 'Signed in as {{password}}' }],
        [{ by: 'label', text: 'hunter2', exact: false }, { by: 'label', text: '{{password}}', exact: false }],
        [{ by: 'role', role: 'button', name: 'Forget hunter2' }, { by: 'role', role: 'button', name: 'Forget {{password}}' }],
        [{ by: 'testId', value: 'hunter2' }, { by: 'testId', value: '{{password}}' }],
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
      assert.deepEqual(redactor.redactFields(retestEventSchema, step), { ...step, name: 'types {{password}}' }, "a step's name is written by a test")
      const download: RetestEvent = { ...stamp, ...scope, type: 'download', sessionId: 'a:page', suggestedFilename: 'hunter2.csv', url: 'http://127.0.0.1/file', state: 'completed', path: 'downloads/hunter2.csv', size: 1 }
      assert.deepEqual(redactor.redactFields(retestEventSchema, download), { ...download, suggestedFilename: '{{password}}.csv', path: 'downloads/{{password}}.csv' })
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
      const [tested] = redacted.files[0]?.tests ?? []
      assert.equal(redacted.failure?.message, '{{password}} failed')
      assert.deepEqual([tested?.testId, tested?.name, tested?.describePath, tested?.evidence], [
        'tests/example.retest.ts > xample',
        'xample',
        ['xample'],
        [{ kind: 'screenshot', path: 'artifacts/xample-failure.png', app: 'xample' }],
      ])
      assert.deepEqual([tested?.failure?.message, tested?.cleanupFailures?.[0]?.message], ['saw {{password}}', '{{password}} stayed'])
    })

    // A page that puts the value in its address writes it percent-encoded, and the redactor must know more than the
    // value as typed.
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

    // Playwright's ARIA tree joins a value's whitespace, writes it in double
    // quotes, escaped, when YAML needs them, and single-quotes a key whose name holds ': '.
    test('hides a value in every form an ARIA tree writes it', () => {
      const redactor = taught({ token: 'x: "y" \\ z', note: ' line one\n line  two ', name: `it's: "q"` })
      const tree = String.raw`- textbox "Token": "x: \"y\" \\ z"
- textbox "Note": line one line two
- 'button "it''s: \"q\""'`
      assert.equal(redactor.redact(tree), `- textbox "Token": "{{token}}"\n- textbox "Note": {{note}}\n- 'button "{{name}}"'`)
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

    test("a response's header names hide each value once, the longest first, in any letter case", () => {
      const redactor = taught({ tok: 'longsecret', other: 'tok' })
      const response = { url: 'http://127.0.0.1:4173/api', status: 200, statusText: 'OK', headers: { 'X-LongSecret': 'tok', 'x-tok': '1' }, body: '' }
      const redacted = redactor.redactCommandResult({ ok: true, kind: 'request', response })
      assert.deepEqual(redacted.ok && redacted.kind === 'request' ? redacted.response.headers : undefined, { 'x-{{tok}}': '{{other}}', 'x-{{other}}': '1' })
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

    test("a locator's CSS selector, pattern and test id are free text in every step", () => {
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
          { by: 'testId', value: '{{password}}' },
        ],
      })
    })

    test("locator texts are free text in every step and in every locator a step holds: a description, alt text, a title, XPath and a filter's text", () => {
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
            has: [{ by: 'altText', text: '{{password}} logo' }, { by: 'testId', value: '{{password}}' }],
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

    test("leaves a page's text that ends with the cut mark as it is, so a check judges what the page showed", () => {
      const redactor = taught({ password: 'password123' })
      const shown = 'Enter your password…'
      assert.equal(redactor.redact(shown), shown)
      const observed = redactor.redactCommandResult({ ok: true, kind: 'observe', observation: { count: 1, visible: true, text: shown, value: null, checked: null, enabled: true, items: [], itemsTruncated: false } })
      assert.ok(observed.ok && observed.kind === 'observe')
      assert.equal(locatorCheck({ matcher: 'toHaveText', text: shown }).passes(observed.observation), true, 'the right check passes')
      assert.equal(locatorCheck({ matcher: 'toHaveText', text: shown, not: true }).passes(observed.observation), false, 'its negation fails')
      assert.equal(locatorCheck({ matcher: 'toHaveText', text: 'Enter your {{password}}…' }).passes(observed.observation), false, 'a check of the placeholder fails')
    })

    test("hides in a step record's text cut past 200 characters the longest start of a value its end keeps, and nothing in a shorter one", () => {
      const redactor = taught({ s1: 'bor-999999', s2: 'harbor-777777', password: 'password123', tricky: '{{password}}!' })
      const long = (end: string): string => `${'Lamp '.repeat(40)}${end}…`
      assert.equal(redactor.redactCut(long('Token harbor')), long('Token {{s2}}'), 'the longest start wins')
      assert.equal(redactor.redactCut(long('Token har')), long('Token {{s2}}'), 'three characters are a start')
      assert.equal(redactor.redactCut(long('Token ha')), long('Token ha'), 'two are not')
      assert.equal(redactor.redactCut(long('Signed in as password123')), long('Signed in as {{password}}'), 'a whole value is hidden as everywhere')
      assert.equal(redactor.redactCut(long('Enter your {{password}}')), long('Enter your {{password}}'), 'an end that is a placeholder is left as it is')
      for (const short of ['Token harbor…', 'Enter your password…', 'pass…']) assert.equal(redactor.redactCut(short), short, `${short} is under 200 characters`)
    })

    test('hides the start of a value at the end of a cut text a placeholder made shorter, or that a placeholder sits inside', () => {
      const redactor = taught({ k1: 'alpha-long-key-0123456789', k2: 'bravo-cut-val-9876543210', knownA: 'known-a-value-11', fp: 'fp3mid-{{knownA}}-8833' })
      const shortened = `P {{k1}} ${'m'.repeat(170)} bravo-cut-…`
      assert.ok(shortened.length < 200)
      assert.equal(redactor.redactCut(shortened), `P {{k1}} ${'m'.repeat(170)} {{k2}}…`)
      assert.equal(redactor.redactCut(`${'Lamp '.repeat(40)}fp3mid-{{knownA}}…`), `${'Lamp '.repeat(40)}{{fp}}…`)
    })

    test('returns the same value while it knows no secret', () => {
      const result = runResult({})
      assert.equal(new Redactor().redactFields(runResultSchema, result), result)
      const slow = { class: 'timeout' as const, message: 'slow' }
      assert.equal(new Redactor().redactFailure(slow), slow)
    })

    test('redacts Basic auth base64 tokens carrying a registered secret, with no false positives', () => {
      const redactor = taught({ password: 'hunter2', short: 'pass' })
      // "bob:hunter2" shifts base64 byte alignment so base64("hunter2") is not even a substring.
      const bob = Buffer.from('bob:hunter2').toString('base64')
      const alice = Buffer.from('alice:hunter2').toString('base64')
      const guest = Buffer.from('alice:guest').toString('base64')
      const placeholderOnly = Buffer.from('alice:{{short}}').toString('base64')
      assert.equal(bob.includes(Buffer.from('hunter2').toString('base64')), false)
      assert.equal(redactor.redact(`Basic ${bob}`), 'Basic {{password}}')
      assert.equal(redactor.redact(`Authorization: Basic ${alice}`), 'Authorization: Basic {{password}}')
      assert.equal(redactor.redact(`basic ${bob}`), 'basic {{password}}')
      assert.equal(redactor.redact(`{"authorization":"Basic ${alice}"}`), '{"authorization":"Basic {{password}}"}')
      assert.equal(redactor.redact(`Basic ${guest}`), `Basic ${guest}`, 'a Basic token with no secret stays untouched')
      assert.equal(redactor.redact(`Basic ${placeholderOnly}`), `Basic ${placeholderOnly}`, 'a placeholder is not treated as a secret')
      assert.equal(redactor.redact(redactor.redact(`Basic ${bob}`)), 'Basic {{password}}', 'idempotent')
      const look = redactor.redactPageLook({
        url: 'https://app.test/',
        title: 'App',
        requests: [{ method: 'GET', url: 'https://app.test/api', headers: { authorization: `Basic ${bob}` }, status: 200 }],
      })
      assert.equal(look.requests?.[0]?.headers['authorization'], 'Basic {{password}}')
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

    test("each request's address, header values and body are redacted, and a cut body keeps back a tail that may begin a value", () => {
      const redactor = new Redactor()
      redactor.learn('token', 'tok-5512')
      const cut = `{"a":"${'x'.repeat(65530)}tok-55…`
      const look = redactor.redactPageLook({
        url: 'https://app.test/',
        title: 'App',
        requests: [
          { method: 'POST', url: 'https://app.test/api/tok-5512?key=tok-5512', headers: { authorization: 'Bearer tok-5512', accept: '*/*' }, body: '{"token":"tok-5512"}', status: 201 },
          { method: 'POST', url: 'https://app.test/api', headers: {}, body: cut },
        ],
      })
      assert.deepEqual(look.requests?.[0], { method: 'POST', url: 'https://app.test/api/{{token}}?key={{token}}', headers: { authorization: 'Bearer {{token}}', accept: '*/*' }, body: '{"token":"{{token}}"}', status: 201 })
      assert.equal(look.requests?.[1]?.body?.slice(-11), 'x{{token}}…')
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
})

describe('secrets', () => {
  const declared = new Map<string, LoadedSecret>([
    ['password', { source: { env: 'TEST_PASSWORD' }, origins: ['https://login.example'] }],
    ['token', { source: { env: 'TEST_TOKEN' }, origins: [] }],
    ['code', { source: { read: async () => 'unused' }, origins: [] }],
  ])
  const config: LoadedConfig = { file: '/work/retest.config.ts', apps: new Map(), runs: [], secrets: declared, timeouts: {} }

  const fill = (secret: string): SecretFill => ({ kind: 'fill', locator: { by: 'testId', value: 'password' }, value: { secret } })
  const on = (pageUrl: string | undefined, signal = new AbortController().signal): FillContext => ({ pageUrl, appOrigins: ['http://127.0.0.1:4173'], timeoutMs: 500, signal })

  describe('resolveSecrets', () => {
    test('reads each env source once and keeps each function source to call on use', () => {
      const resolved = resolveSecrets(config, { TEST_PASSWORD: 'hunter2', TEST_TOKEN: 'abcd' })
      assert.ok(resolved.ok)
      assert.deepEqual(resolved.secrets.get('password'), { value: 'hunter2' })
      assert.deepEqual(resolved.secrets.get('token'), { value: 'abcd' })
      const code = resolved.secrets.get('code')
      assert.ok(code !== undefined && 'read' in code)
    })

    test('a variable that is missing or empty is a setup failure naming every such secret', () => {
      assert.deepEqual(resolveSecrets(config, { TEST_TOKEN: '' }), {
        ok: false,
        failure: {
          class: 'setup_failed',
          message:
            'The secret "password" reads TEST_PASSWORD, which is not set. The secret "token" reads TEST_TOKEN, which is empty. Set them in the environment that runs Retest.',
        },
      })
    })

    test('a value shorter than four characters is a setup failure that never quotes it', () => {
      const resolved = resolveSecrets(config, { TEST_PASSWORD: 'x7z', TEST_TOKEN: 'long enough' })
      assert.deepEqual(resolved, {
        ok: false,
        failure: {
          class: 'setup_failed',
          message: 'The secret "password", read from TEST_PASSWORD, is shorter than 4 characters, too short to redact safely. Use a longer value.',
        },
      })
      assert.ok(!resolved.ok && !resolved.failure.message.includes('x7z'))
      assert.equal(resolveSecrets(config, { TEST_PASSWORD: 'abcd', TEST_TOKEN: 'long enough' }).ok, true)
    })

    test('values given ready are held to the same length', () => {
      assert.deepEqual(secretValuesProblem(new Map([['pin', { value: '123' }], ['code', { read: async () => 'x' }], ['token', { value: 'abcd' }]])), {
        class: 'setup_failed',
        message: 'The secret "pin" is shorter than 4 characters, too short to redact safely. Use a longer value.',
      })
      assert.equal(secretValuesProblem(new Map([['token', { value: 'abcd' }]])), undefined)
    })

    test('names the variables env sources read, which the test process never sees', () => {
      assert.deepEqual(secretVariables(declared), ['TEST_PASSWORD', 'TEST_TOKEN'])
    })
  })

  describe('SecretFiller', () => {
    function filler(secrets: ReadonlyMap<string, ResolvedSecret>): { filler: SecretFiller; redactor: Redactor } {
      const redactor = new Redactor()
      return { filler: new SecretFiller(secrets, declared, redactor), redactor }
    }

    test('types a value on an origin of the test apps, labelled with its secret, and teaches env values to the redactor at once', async () => {
      const { filler: secrets, redactor } = filler(new Map([['password', { value: 'hunter2' }]]))
      assert.equal(redactor.redact('hunter2'), '{{password}}')
      assert.deepEqual(await secrets.resolve(fill('password'), on('http://127.0.0.1:4173/login')), {
        ok: true,
        command: {
          kind: 'fill',
          locator: { by: 'testId', value: 'password' },
          value: 'hunter2',
          secret: 'password',
          allowedOrigins: ['http://127.0.0.1:4173', 'https://login.example'],
        },
      })
      assert.equal((await secrets.resolve(fill('password'), on('https://login.example/sso'))).ok, true, 'an origin secretOrigins lists')
    })

    // The page checks again as it types, since it may have moved since the navigation the parent last saw.
    test('binds the fill to the same origins it checked, once each', async () => {
      const { filler: secrets } = filler(new Map([['token', { value: 'abcd-1234' }]]))
      const context = { ...on('http://127.0.0.1:4173/'), appOrigins: ['http://127.0.0.1:4173', 'http://127.0.0.1:4173'] }
      const resolved = await secrets.resolve(fill('token'), context)
      assert.ok(resolved.ok)
      assert.deepEqual(resolved.command.allowedOrigins, ['http://127.0.0.1:4173'])
    })

    test('refuses any other origin, and a page that has opened nothing, without reading the value', async () => {
      let reads = 0
      const { filler: secrets } = filler(new Map([['code', { read: async () => `code-${++reads}` }]]))
      const refused = await secrets.resolve(fill('code'), on('https://evil.example/login'))
      assert.deepEqual(refused, {
        ok: false,
        failure: {
          class: 'not_actionable',
          message:
            'Refused: R1 secret-stays-out\nRetest did not type the secret "code": the page is on https://evil.example, and it may be typed only on http://127.0.0.1:4173.\nAdd the origin to secretOrigins if it belongs there.',
          details: { origin: 'https://evil.example', rule: 'R1' },
        },
      })
      const blank = await secrets.resolve(fill('code'), on(undefined))
      assert.ok(!blank.ok)
      assert.match(blank.failure.message, /the page has not opened a web address yet/)
      assert.deepEqual(blank.failure.details, { origin: null, rule: 'R1' })
      assert.equal(reads, 0, 'the source was never called')
    })

    // An Electron app can show its own page under any address, so a base URL of another app never vouches for its window.
    test('an Electron window takes a secret only on an origin secretOrigins lists, never on a base URL, without reading the value', async () => {
      let reads = 0
      const secrets = new SecretFiller(new Map([['password', { read: async () => `pass-${++reads}` }], ['token', { read: async () => `token-${++reads}` }]]), declared, new Redactor())
      const electron = (pageUrl: string): FillContext => ({ ...on(pageUrl), target: 'electron' })
      assert.deepEqual(await secrets.resolve(fill('password'), electron('http://127.0.0.1:4173/login')), {
        ok: false,
        failure: {
          class: 'not_actionable',
          message:
            'Refused: R1 secret-stays-out\nRetest did not type the secret "password": the window is on http://127.0.0.1:4173, and in an Electron app it may be typed only on https://login.example, the origins secretOrigins lists for it. An Electron app shows whatever origin it chooses, so no base URL counts there.\nAdd the origin to secretOrigins if it belongs there.',
          details: { origin: 'http://127.0.0.1:4173', rule: 'R1' },
        },
      })
      assert.deepEqual(await secrets.resolve(fill('token'), electron('http://127.0.0.1:4173/login')), {
        ok: false,
        failure: {
          class: 'not_actionable',
          message:
            'Refused: R1 secret-stays-out\nRetest did not type the secret "token": the window is on http://127.0.0.1:4173, and in an Electron app it may be typed only on an origin secretOrigins lists for it, and it lists none. An Electron app shows whatever origin it chooses, so no base URL counts there.\nAdd the origin to secretOrigins if it belongs there.',
          details: { origin: 'http://127.0.0.1:4173', rule: 'R1' },
        },
      })
      assert.equal(reads, 0, 'no source was called for a refused window')
      const listed = await secrets.resolve(fill('password'), electron('https://login.example/sso'))
      assert.deepEqual(listed.ok ? listed.command.allowedOrigins : listed.failure, ['https://login.example'], 'the fill is bound to the listed origin alone')
      const web = await secrets.resolve(fill('password'), { ...on('http://127.0.0.1:4173/login'), target: 'web' })
      assert.deepEqual(web.ok ? web.command.allowedOrigins : web.failure, ['http://127.0.0.1:4173', 'https://login.example'], 'a web page keeps its base URLs')
    })

    // An Electron app's window can be reached before its first document commits, as one under load was.
    describe('on a window that has opened no address yet', () => {
      const blankWindow = 'Refused: R1 secret-stays-out\nRetest did not type the secret "password": the window has not opened a web address yet, and in an Electron app it may be typed only on https://login.example, the origins secretOrigins lists for it. An Electron app shows whatever origin it chooses, so no base URL counts there.\nAdd the origin to secretOrigins if it belongs there.'
      // A window whose address is `first` until `after` ms have passed, then `then`; it counts how often it was read.
      function windowAt(first: string | undefined, then: string, after: number, timeoutMs: number, signal = new AbortController().signal): { context: FillContext; reads: () => number } {
        const opened = performance.now()
        let reads = 0
        const currentUrl = (): string | undefined => { reads += 1; return performance.now() - opened >= after ? then : first }
        return { context: { ...on(first, signal), currentUrl, timeoutMs, target: 'electron' }, reads: () => reads }
      }

      test("waits within the fill's time for the first address, and checks that address as any", async () => {
        const { filler: secrets } = filler(new Map([['password', { value: 'hunter2' }]]))
        const started = performance.now()
        const resolved = await secrets.resolve(fill('password'), windowAt(undefined, 'https://login.example/sso', 60, 2000).context)
        assert.ok(performance.now() - started >= 50, 'it waited for the address')
        assert.deepEqual(resolved.ok ? resolved.command.allowedOrigins : resolved.failure, ['https://login.example'])
        const blank = await secrets.resolve(fill('password'), windowAt('about:blank', 'http://127.0.0.1:4173/index.html', 40, 2000).context)
        assert.deepEqual(blank.ok ? blank.command : blank.failure.details, { origin: 'http://127.0.0.1:4173', rule: 'R1' }, 'the first address is refused when secretOrigins does not list it')
      })

      test('refuses in the same words once its time is spent with no address, without reading the value', async () => {
        let reads = 0
        const secrets = new SecretFiller(new Map([['password', { read: async () => `pass-${++reads}` }]]), declared, new Redactor())
        const started = performance.now()
        const refused = await secrets.resolve(fill('password'), windowAt('about:blank', 'about:blank', 0, 120).context)
        assert.ok(performance.now() - started >= 110, "it waited out the fill's time")
        assert.deepEqual(refused, { ok: false, failure: { class: 'not_actionable', message: blankWindow, details: { origin: null, rule: 'R1' } } })
        assert.equal(reads, 0)
      })

      test('refuses a window on an address secretOrigins does not list at once, without reading its address again', async () => {
        const { filler: secrets } = filler(new Map([['password', { value: 'hunter2' }]]))
        const known = windowAt('http://127.0.0.1:4173/login', 'https://login.example/sso', 0, 2000)
        const started = performance.now()
        const refused = await secrets.resolve(fill('password'), known.context)
        assert.ok(performance.now() - started < 50)
        assert.equal(known.reads(), 0)
        assert.equal(refused.ok ? undefined : refused.failure.message, 'Refused: R1 secret-stays-out\nRetest did not type the secret "password": the window is on http://127.0.0.1:4173, and in an Electron app it may be typed only on https://login.example, the origins secretOrigins lists for it. An Electron app shows whatever origin it chooses, so no base URL counts there.\nAdd the origin to secretOrigins if it belongs there.')
      })

      test('a fill stopped while it waits ends as the stop says, and reads nothing', async () => {
        let reads = 0
        const secrets = new SecretFiller(new Map([['password', { read: async () => `pass-${++reads}` }]]), declared, new Redactor())
        const controller = new AbortController()
        const stop = failure('interrupted', 'The run was interrupted.')
        setTimeout(() => controller.abort(stop), 30)
        const stopped = await secrets.resolve(fill('password'), windowAt(undefined, 'https://login.example/sso', 5000, 2000, controller.signal).context)
        assert.deepEqual(stopped, {
          ok: false,
          failure: { class: 'interrupted', message: 'The run was interrupted. Retest stopped waiting for the page to open an address for the secret "password", and typed nothing.', details: { inputSent: false } },
        })
        assert.equal(reads, 0)
      })

      test('reads the value in the time the wait left', async () => {
        const secrets = new SecretFiller(new Map([['password', { read: () => new Promise<string>(() => {}) }]]), declared, new Redactor())
        const resolved = await secrets.resolve(fill('password'), windowAt(undefined, 'https://login.example/sso', 80, 200).context)
        const took = resolved.ok ? undefined : /it took longer than (\d+) ms$/.exec(resolved.failure.message)?.[1]
        assert.ok(took !== undefined && Number(took) <= 130, `the read had what was left of 200 ms after about 80: ${took} ms`)
      })
    })

    test('a refused page whose host secretOrigins lists without a scheme is told that name reads as a bundle id', async () => {
      const native = new Map<string, LoadedSecret>([['pin', { source: { env: 'TEST_PIN' }, origins: ['https://login.example', 'example.com', 'dev.retest.fixtures.taskphone'] }]])
      const secrets = new SecretFiller(new Map([['pin', { value: 'pin-4821' }]]), native, new Redactor())
      const refused = await secrets.resolve(fill('pin'), on('https://Example.com/login'))
      assert.equal(
        refused.ok ? undefined : refused.failure.message,
        'Refused: R1 secret-stays-out\nRetest did not type the secret "pin": the page is on https://example.com, and it may be typed only on http://127.0.0.1:4173, https://login.example, example.com, dev.retest.fixtures.taskphone.\nsecretOrigins lists example.com without a scheme, which Retest reads as a native app\'s bundle id: write https://example.com if this page is where it belongs.',
      )
      const elsewhere = await secrets.resolve(fill('pin'), on('https://other.example/login'))
      assert.match(elsewhere.ok ? '' : elsewhere.failure.message, /\.\nAdd the origin to secretOrigins if it belongs there\.$/, 'a page on another host gets the usual advice')
    })

    test('calls a function source on every use and teaches each new value to the redactor', async () => {
      let reads = 0
      const { filler: secrets, redactor } = filler(new Map([['code', { read: async () => `code-${++reads}` }]]))
      const values: string[] = []
      for (let use = 0; use < 2; use++) {
        const resolved = await secrets.resolve(fill('code'), on('http://127.0.0.1:4173/'))
        assert.ok(resolved.ok)
        values.push(resolved.command.value)
      }
      assert.deepEqual(values, ['code-1', 'code-2'])
      assert.equal(redactor.redact('code-1 then code-2'), '{{code}} then {{code}}')
    })

    test('a source that throws, rejects, gives no text or takes too long fails the fill as setup, with the value hidden', async () => {
      const sources: [ResolvedSecret, RegExp][] = [
        [{ read: () => { throw new Error('vault is down') } }, /: vault is down$/],
        [{ read: async () => Promise.reject(new Error('expired')) }, /: expired$/],
        [{ read: async () => '' }, /: it gave no text$/],
        [{ read: async () => '42' }, /^The secret "code" is shorter than 4 characters, too short to redact safely\. Use a longer value\.$/],
        [{ read: () => new Promise<string>(() => {}) }, /: it took longer than 500 ms$/],
      ]
      for (const [source, message] of sources) {
        const resolved = await filler(new Map([['code', source]])).filler.resolve(fill('code'), on('http://127.0.0.1:4173/'))
        assert.ok(!resolved.ok)
        assert.equal(resolved.failure.class, 'setup_failed')
        assert.match(resolved.failure.message, message)
      }
      const leaking = new Map<string, ResolvedSecret>([['password', { value: 'hunter2' }], ['code', { read: async () => Promise.reject(new Error('hunter2 rejected')) }]])
      const resolved = await filler(leaking).filler.resolve(fill('code'), on('http://127.0.0.1:4173/'))
      assert.ok(!resolved.ok)
      assert.equal(resolved.failure.message, 'Retest could not read the secret "code": {{password}} rejected')
    })

    test('a secret the config does not declare is a usage failure', async () => {
      const resolved = await filler(new Map()).filler.resolve(fill('missing'), on('http://127.0.0.1:4173/'))
      assert.deepEqual(resolved, { ok: false, failure: { class: 'usage', message: 'secret("missing") is not one of the config\'s secrets.' } })
    })
  })

  describe("a function source's signal", () => {
    const page = 'http://127.0.0.1:4173/login'
    const reasonName = (signal: AbortSignal | undefined): string | undefined => (signal?.reason instanceof DOMException ? signal.reason.name : undefined)

    function waiting(signals: AbortSignal[]): ReadonlyMap<string, ResolvedSecret> {
      return new Map([['code', {
        read: ({ signal }) => {
          signals.push(signal)
          return new Promise<string>(() => {})
        },
      }]])
    }

    test('is aborted once the fill runs out of time, which fails it as before', async () => {
      const signals: AbortSignal[] = []
      const redactor = new Redactor()
      const resolved = await new SecretFiller(waiting(signals), declared, redactor).resolve(fill('code'), { ...on(page), timeoutMs: 30 })
      assert.deepEqual(resolved, { ok: false, failure: { class: 'setup_failed', message: 'Retest could not read the secret "code": it took longer than 30 ms' } })
      assert.deepEqual([signals.length, signals[0]?.aborted, reasonName(signals[0])], [1, true, 'TimeoutError'])
    })

    test('is aborted once the fill is stopped, which ends it as its reason says, typing nothing, and never after the value came', async () => {
      const signals: AbortSignal[] = []
      const stop = new AbortController()
      const resolving = new SecretFiller(waiting(signals), declared, new Redactor()).resolve(fill('code'), on(page, stop.signal))
      await Promise.resolve()
      assert.equal(signals[0]?.aborted, false, 'not before it is stopped')
      stop.abort({ class: 'interrupted', message: 'The run was interrupted.' })
      assert.deepEqual(await resolving, {
        ok: false,
        failure: { class: 'interrupted', message: 'The run was interrupted. Retest stopped reading the secret "code", and typed nothing.', details: { inputSent: false } },
      })
      assert.deepEqual([signals[0]?.aborted, reasonName(signals[0])], [true, 'AbortError'])
      const quick = new Map<string, ResolvedSecret>([['code', {
        read: async ({ signal }) => {
          signals.push(signal)
          return 'code-5521'
        },
      }]])
      const later = new AbortController()
      const resolved = await new SecretFiller(quick, declared, new Redactor()).resolve(fill('code'), on(page, later.signal))
      later.abort({ class: 'interrupted', message: 'The run was interrupted.' })
      assert.equal(resolved.ok ? resolved.command.value : undefined, 'code-5521')
      assert.equal(signals[1]?.aborted, false)
    })

    // The source may still give its value after Retest stopped waiting, and the app may show that value afterwards.
    test('a value that arrives after the fill ran out of time, or was stopped, is still taught to the redactor', async () => {
      for (const ending of ['timed out', 'stopped'] as const) {
        const late = Promise.withResolvers<string>()
        const redactor = new Redactor()
        const source = new Map<string, ResolvedSecret>([['code', { read: () => late.promise }]])
        const stop = new AbortController()
        const resolving = new SecretFiller(source, declared, redactor).resolve(fill('code'), { ...on(page, stop.signal), timeoutMs: ending === 'timed out' ? 30 : 5000 })
        if (ending === 'stopped') stop.abort({ class: 'interrupted', message: 'The run was interrupted.' })
        const resolved = await resolving
        assert.equal(resolved.ok, false, ending)
        late.resolve('code-8812')
        await new Promise((resolve) => setImmediate(resolve))
        assert.equal(redactor.redact('your code is code-8812'), 'your code is {{code}}', ending)
      }
    })

    test('a late value too short to hide, or a late failure, teaches nothing and is never left unhandled', async () => {
      const short = Promise.withResolvers<string>()
      const failing = Promise.withResolvers<string>()
      const redactor = new Redactor()
      const sources = new Map<string, ResolvedSecret>([['code', { read: () => short.promise }], ['token', { read: () => failing.promise }]])
      const filler = new SecretFiller(sources, declared, redactor)
      await filler.resolve(fill('code'), { ...on(page), timeoutMs: 20 })
      await filler.resolve(fill('token'), { ...on(page), timeoutMs: 20 })
      short.resolve('42')
      failing.reject(new Error('vault is down'))
      await new Promise((resolve) => setImmediate(resolve))
      assert.equal(redactor.active, false)
    })

    test('a fill stopped before it began never waits for its source', async () => {
      const signals: AbortSignal[] = []
      const started = performance.now()
      const resolved = await new SecretFiller(waiting(signals), declared, new Redactor()).resolve(fill('code'), { ...on(page, AbortSignal.abort({ class: 'timeout', message: 'The test ran out of time.' })), timeoutMs: 5000 })
      assert.ok(performance.now() - started < 1000)
      assert.equal(resolved.ok ? undefined : resolved.failure.class, 'timeout')
      assert.equal(signals[0]?.aborted, true)
    })
  })
})
