import type { DiagnosticCollection, DiagnosticSink } from '../../src/diagnostics/observations.ts'
import type { OwnedBrowser, RequestResult, WriteRequest } from '../../src/driver/contract.ts'
import type { Request, Route } from '../../src/driver/playwright/library.ts'
import type { PageSession } from '../../src/driver/playwright/session.ts'
import type { PageCommand } from '../../src/protocol/commands.ts'
import type { SourceLocation } from '../../src/protocol/failures.ts'
import type { Mutation } from '../../src/runner/mutants.ts'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from 'node:test'
import { failRequests, isIdSegment, sameSiteApi } from '../../src/driver/playwright/network.ts'
import { AttemptMutation, mutantWaitMs } from '../../src/runner/mutants.ts'
import { RunSession } from '../../src/runner/run-session.ts'
import { RunStore } from '../../src/store/run-store.ts'
import { fakeLauncher } from '../support/fake-browser.ts'
import { pageScope } from '../support/page-scope.ts'
import { tempProject } from '../support/project.ts'
import { newRunFolder, quickTimeouts } from '../support/run-harness.ts'

const save: PageCommand = { kind: 'click', locator: { by: 'role', role: 'button', name: 'Save' } }
const dismiss: PageCommand = { kind: 'click', locator: { by: 'role', role: 'button', name: 'Dismiss' } }
const title: PageCommand = { kind: 'fill', locator: { by: 'label', text: 'Title' }, value: 'Milk' }
const look: PageCommand = { kind: 'observe', locator: { by: 'role', role: 'status' } }
const at = (line: number): SourceLocation => ({ file: 'tests/notes.retest.ts', line, column: 3 })
const keep = (text: string): string => text
const post: WriteRequest = { method: 'POST', origin: 'http://127.0.0.1:4173', path: '/api/tasks' }

test('skip-action takes the last input step before a page check, and skips it only at the same place on the same line', () => {
  const first = new AttemptMutation()
  first.skipped(title, at(4))
  first.skipped(save, at(5))
  first.passed(40, true)
  // An input step after the body's last page check, a check a hook made, and a key held down alone change nothing.
  first.skipped(title, at(7))
  first.passed(900, false)
  first.skipped({ kind: 'press', key: 'Shift', stroke: 'down' }, at(8))
  const { redact: _redact, ...facts } = first.facts(keep)
  assert.deepEqual(facts, { input: { position: 2, line: 'tests/notes.retest.ts:5', step: "getByRole('button', { name: 'Save' }).click()" }, longestWaitMs: 900, acted: false })

  // A look and a key let up are no input steps, so the mutant counts the same steps, and skips the second with what nothing changed answers.
  const mutant = { name: 'skip-action', position: 2, line: 'tests/notes.retest.ts:5', subject: 'fill', waitMs: 1000 } as const
  const skipping = new AttemptMutation(mutant)
  assert.equal(skipping.skipped(look, at(3)), undefined)
  assert.equal(skipping.skipped({ kind: 'press', key: 'Shift', stroke: 'up' }, at(3)), undefined)
  assert.equal(skipping.skipped(title, at(4)), undefined)
  assert.deepEqual(skipping.skipped(save, at(5)), { ok: true, kind: 'click' })
  assert.equal(skipping.skipped(save, at(5)), undefined)
  assert.equal(skipping.facts(keep).acted, true)
  assert.deepEqual(new AttemptMutation({ ...mutant, position: 1, line: 'tests/notes.retest.ts:9' }).skipped({ kind: 'check', locator: { by: 'label', text: 'Done' } }, at(9)), { ok: true, kind: 'check', changed: false })

  // A banner the first run never had puts its own step first: no step is at the first run's place on its line.
  const shifted = new AttemptMutation({ ...mutant, position: 1, line: 'tests/notes.retest.ts:6' })
  assert.equal(shifted.skipped(dismiss, at(5)), undefined)
  assert.equal(shifted.skipped(save, at(6)), undefined)
  assert.equal(shifted.facts(keep).acted, false)
})

test("network-fail takes the body's last write request before a check that no route answered, and fails it only while the body runs", async () => {
  const told: ((request: WriteRequest, routed: () => boolean, status?: () => number | undefined) => void)[] = []
  const page = {
    onWriteRequest: (listener: (request: WriteRequest, routed: () => boolean, status?: () => number | undefined) => void): (() => void) => {
      told.push(listener)
      return () => undefined
    },
  }
  let body = false
  const first = new AttemptMutation()
  first.follow(new Map([['web', page]]), () => body)
  const hear = told[0]
  assert.ok(hear !== undefined)
  hear({ ...post, path: '/api/seed' }, () => false, () => 200)
  body = true
  hear(post, () => false, () => 201)
  hear({ ...post, method: 'DELETE', path: '/api/tasks/:id' }, () => true, () => 200)
  first.passed(10, true)
  // Trailing writes after the last page check (analytics/teardown) are ignored.
  hear({ ...post, path: '/api/analytics' }, () => false, () => 200)
  first.passed(20, false)
  assert.deepEqual(first.facts(keep).write, { app: 'web', request: post, occurrence: 1 })

  const failing: ((count?: number) => boolean)[] = []
  const failingPage = {
    failRequests: (_request: WriteRequest, fails: (count?: number) => boolean): Promise<RequestResult> => {
      failing.push(fails)
      return Promise.resolve({ ok: true })
    },
  }
  const mutant = new AttemptMutation({ name: 'network-fail', app: 'web', request: post, occurrence: 1, subject: 'POST /api/tasks', waitMs: 1000 })
  let running = false
  // A mutant attempt keeps no write request, and fails its request only on the app it was made on.
  assert.deepEqual(mutant.follow(new Map([['web', page]]), () => running), [])
  assert.equal(mutant.failOn('admin', failingPage, 1000), undefined)
  assert.deepEqual(await mutant.failOn('web', failingPage, 1000), { ok: true })
  assert.equal(failing[0]?.(), false)
  assert.equal(mutant.facts(keep).acted, false)
  running = true
  assert.equal(failing[0]?.(), true)
  assert.equal(mutant.facts(keep).acted, true)
})

test('network-fail skips 4xx/5xx baseline writes, keeps undefined/2xx/3xx writes, and tracks 1-based unrouted occurrence', () => {
  const listeners: ((request: WriteRequest, routed: () => boolean, status?: () => number | undefined) => void)[] = []
  const page = {
    onWriteRequest: (listener: (request: WriteRequest, routed: () => boolean, status?: () => number | undefined) => void): (() => void) => {
      listeners.push(listener)
      return () => undefined
    },
  }
  const graphql: WriteRequest = { method: 'POST', origin: 'http://127.0.0.1:4173', path: '/graphql' }

  // Error-path test: only a 422 response -> not_applicable (write is undefined).
  const errorPath = new AttemptMutation()
  errorPath.follow(new Map([['web', page]]), () => true)
  listeners.at(-1)?.(post, () => false, () => 422)
  errorPath.passed(15, true)
  assert.equal(errorPath.facts(keep).write, undefined)

  // Fast optimistic test where response status is still undefined -> still selected.
  const optimistic = new AttemptMutation()
  optimistic.follow(new Map([['web', page]]), () => true)
  listeners.at(-1)?.(post, () => false, () => undefined)
  optimistic.passed(5, true)
  assert.deepEqual(optimistic.facts(keep).write, { app: 'web', request: post, occurrence: 1 })

  // Multiple matching writes: #1 read (200), #2 routed (ignored), #3 failed validation (400), #4 save (200) -> occurrence 3.
  const multi = new AttemptMutation()
  multi.follow(new Map([['web', page]]), () => true)
  const hear = listeners.at(-1)
  hear?.(graphql, () => false, () => 200)
  hear?.(graphql, () => true, () => 200)
  hear?.(graphql, () => false, () => 400)
  hear?.(graphql, () => false, () => 200)
  multi.passed(20, true)
  assert.deepEqual(multi.facts(keep).write, { app: 'web', request: graphql, occurrence: 3 })
})

test('failRequests fulfills only the target occurrence in the body and records acted only when that occurrence fires', async () => {
  const graphql: WriteRequest = { method: 'POST', origin: 'http://127.0.0.1:4173', path: '/graphql' }
  let handler: ((route: Route, request: Request) => Promise<void>) | undefined
  const fakePage = {} as PageSession['page']
  const fakeContext = {
    route: async (_matcher: (url: URL) => boolean, given: (route: Route, request: Request) => Promise<void>): Promise<void> => {
      handler = given
    },
  } as unknown as PageSession['context']
  const session = { page: fakePage, context: fakeContext, lost: () => undefined } as unknown as PageSession

  const attempt = new AttemptMutation({ name: 'network-fail', app: 'web', request: graphql, occurrence: 2, subject: 'POST /graphql', waitMs: 1000 })
  let inBody = false
  attempt.follow(new Map(), () => inBody)
  const result = await attempt.failOn('web', { failRequests: (request, fails, timeoutMs) => failRequests(session, request, fails, timeoutMs) }, 1000)
  assert.deepEqual(result, { ok: true })
  assert.ok(handler !== undefined)

  const send = async (): Promise<'fallback' | number> => {
    let outcome: 'fallback' | number = 'fallback'
    const route = {
      fallback: async () => {
        outcome = 'fallback'
      },
      fulfill: async (response: { status: number }) => {
        outcome = response.status
      },
    } as unknown as Route
    const request = {
      url: () => 'http://127.0.0.1:4173/graphql',
      resourceType: () => 'fetch',
      method: () => 'POST',
      serviceWorker: () => null,
      frame: () => ({ page: () => fakePage }),
    } as unknown as Request
    await handler?.(route, request)
    return outcome
  }

  // Hook request: falls back and does not advance body occurrence count.
  assert.equal(await send(), 'fallback')
  assert.equal(attempt.facts(keep).acted, false)
  // Body #1 (read): falls back and does NOT mark acted.
  inBody = true
  assert.equal(await send(), 'fallback')
  assert.equal(attempt.facts(keep).acted, false)
  // Body #2 (write): fulfills 500 and marks acted.
  assert.equal(await send(), 500)
  assert.equal(attempt.facts(keep).acted, true)
  // Body #3: falls back.
  assert.equal(await send(), 'fallback')
})

test('isIdSegment normalizes numeric, UUID, hex and opaque token segments without collapsing static REST words', () => {
  assert.equal(isIdSegment('41'), true)
  assert.equal(isIdSegment('550e8400-e29b-41d4-a716-446655440000'), true)
  assert.equal(isIdSegment('a1b2c3d4'), true)
  assert.equal(isIdSegment('507f1f77bcf86cd799439011'), true)
  assert.equal(isIdSegment('ord_123456789012'), true)
  assert.equal(isIdSegment('eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N'), true)
  assert.equal(isIdSegment('01ARZ3NDEKTSV4RRFFQ69G5FAV'), true)
  assert.equal(isIdSegment('notification-settings'), false)
  assert.equal(isIdSegment('billing-addresses'), false)
  assert.equal(isIdSegment('email_preferences'), false)
  assert.equal(isIdSegment('notes-secret-4821'), false)
  assert.equal(isIdSegment('inbox'), false)
  assert.equal(isIdSegment('2026-12-09'), false)
})

test('sameSiteApi matches same origin, different port on same host, and sibling subdomains, rejecting cross-site origins', () => {
  assert.equal(sameSiteApi('http://localhost:3000', 'http://localhost:3000/tasks'), true)
  assert.equal(sameSiteApi('http://localhost:4000', 'http://localhost:3000/tasks'), true)
  assert.equal(sameSiteApi('http://127.0.0.1:4000', 'http://127.0.0.1:3000/tasks'), true)
  assert.equal(sameSiteApi('http://[::1]:4000', 'http://[::1]:3000/tasks'), true)
  assert.equal(sameSiteApi('https://api.example.com', 'https://app.example.com/tasks'), true)
  assert.equal(sameSiteApi('https://api.shop.co.uk', 'https://app.shop.co.uk/cart'), true)
  assert.equal(sameSiteApi('https://analytics.google.com', 'https://app.example.com/tasks'), false)
  assert.equal(sameSiteApi('https://other.co.uk', 'https://shop.co.uk/cart'), false)
  assert.equal(sameSiteApi('https://other.com.au', 'https://shop.com.au/cart'), false)
  assert.equal(sameSiteApi('http://127.0.0.2:4000', 'http://127.0.0.1:3000/tasks'), false)
  assert.equal(sameSiteApi('https://api.example.com', 'about:blank'), false)
})

test('diagnostics.strict fails a baseline run on a 500 response but is disabled on mutant runs', async () => {
  const root = tempProject({
    'tests/hollow.retest.ts': `import { expect, test } from 'retest'
test('checks link', async ({ page }) => {
  await page.goto('/tasks')
  await expect(page.getByTestId('tasks-link')).toBeVisible()
})
`,
  })
  const launchWith500 = (): ((options: Parameters<ReturnType<typeof fakeLauncher>['launch']>[0], timeoutMs: number) => Promise<OwnedBrowser>) => {
    const inner = fakeLauncher().launch
    return async (options, timeoutMs) => {
      const browser = await inner(options, timeoutMs)
      const open = browser.newPage.bind(browser)
      browser.newPage = async (pageOptions: Parameters<OwnedBrowser['newPage']>[0], pageTimeoutMs: number) => {
        const page = await open(pageOptions, pageTimeoutMs)
        let sink: DiagnosticSink | undefined
        const runCommand = page.execute.bind(page)
        page.execute = async (command, commandTimeoutMs, signal, commandToken) => {
          const result = await runCommand(command, commandTimeoutMs, signal, commandToken)
          if (command.kind === 'goto' && sink !== undefined) {
            const time = Date.now()
            sink.observe({ kind: 'request', key: 'r1', method: 'POST', url: 'http://127.0.0.1:4173/api/tasks', time })
            sink.observe({ kind: 'response', key: 'r1', status: 500, time })
            sink.observe({ kind: 'finished', key: 'r1', time, durationMs: 1 })
          }
          return result
        }
        return Object.assign(page, {
          async collectDiagnostics(given: DiagnosticSink): Promise<DiagnosticCollection> {
            sink = given
            return { scope: pageScope, stop: () => undefined }
          },
        })
      }
      return browser
    }
  }
  const runOnce = async (mutation: Mutation) => {
    const store = RunStore.create(newRunFolder())
    try {
      const session = new RunSession({
        options: {
          files: [join(root, 'tests/hollow.retest.ts')],
          rootDir: root,
          apps: { kind: 'browser', browserPath: '/fake/chromium', baseUrl: 'http://127.0.0.1:4173' },
          timeouts: quickTimeouts,
          outputDir: store.directory,
          headless: true,
          workers: 1,
          diagnostics: { strict: { httpErrors: true } },
          lastRunFile: false,
          signal: new AbortController().signal,
        },
        reporters: [],
        launch: launchWith500(),
        store,
        mutation,
      })
      return await session.run()
    } finally {
      store.close()
    }
  }

  const baseline = await runOnce({ facts: new Map() })
  assert.equal(baseline.files[0]?.tests[0]?.status, 'failed')
  assert.equal(baseline.files[0]?.tests[0]?.failure?.class, 'host_check_failed')

  const mutantRun = await runOnce({ facts: new Map(), mutants: new Map() })
  assert.equal(mutantRun.files[0]?.tests[0]?.status, 'passed')
})

test("on a phone, whose page tells no request, network-fail has nothing to break, and skip-action skips a tap or a swipe as a browser's click", () => {
  const tap: PageCommand = { kind: 'tap', locator: { by: 'testId', value: 'sign-in-button' } }
  const first = new AttemptMutation()
  assert.deepEqual(first.follow(new Map([['phone', {}]]), () => true), [])
  first.skipped({ kind: 'fill', locator: { by: 'testId', value: 'account-field' }, value: 'ada' }, at(4))
  first.skipped(tap, at(5))
  // A scroll sends the app no input, so it is no step.
  first.skipped({ kind: 'scroll', x: 0, y: 200 }, at(6))
  first.passed(1500, true)
  const { redact: _redact, ...facts } = first.facts(keep)
  // No write request, so verify answers network-fail not_applicable.
  assert.deepEqual(facts, { input: { position: 2, line: 'tests/notes.retest.ts:5', step: "getByTestId('sign-in-button').tap()" }, longestWaitMs: 1500, acted: false })

  const mutant = { name: 'skip-action', position: 2, line: 'tests/notes.retest.ts:5', subject: 'tap', waitMs: 4500 } as const
  // The check after the skipped tap fails: the mutant acted first, so the failure kills it.
  const killed = new AttemptMutation(mutant)
  killed.skipped({ kind: 'fill', locator: { by: 'testId', value: 'account-field' }, value: 'ada' }, at(4))
  assert.deepEqual(killed.skipped(tap, at(5)), { ok: true, kind: 'tap' })
  killed.failed(false)
  assert.deepEqual([killed.facts(keep).acted, killed.facts(keep).failedFirst], [true, undefined])
  // The check passes all the same: the mutant acted and nothing failed, so it survived.
  const survived = new AttemptMutation({ ...mutant, position: 1 })
  assert.deepEqual(survived.skipped({ kind: 'swipe', direction: 'up' }, at(5)), { ok: true, kind: 'swipe' })
  survived.passed(30, true)
  assert.deepEqual([survived.facts(keep).acted, survived.facts(keep).failedFirst], [true, undefined])
})

test('only a failure first seen after the mutant acted, in the body, can be its doing', () => {
  const mutant = { name: 'skip-action', position: 1, line: 'tests/notes.retest.ts:5', subject: 'fill', waitMs: 1000 } as const
  const ran = (steps: (boolean | 'skip')[]): string | undefined => {
    const attempt = new AttemptMutation(mutant)
    for (const step of steps) {
      if (step === 'skip') attempt.skipped(save, at(5))
      else attempt.failed(step)
    }
    return attempt.facts(keep).failedFirst
  }
  assert.equal(ran(['skip', false, true]), undefined)
  assert.equal(ran([false, 'skip']), 'before the mutant acted')
  assert.equal(ran(['skip', true, false]), 'in a hook')
})

test("a mutant's check wait is three times the first run's longest, within the configured wait and never under a second", () => {
  assert.equal(mutantWaitMs(5000, 120), 1000)
  assert.equal(mutantWaitMs(5000, 700), 2100)
  assert.equal(mutantWaitMs(5000, 4000), 5000)
  assert.equal(mutantWaitMs(500, 0), 1000)
})
