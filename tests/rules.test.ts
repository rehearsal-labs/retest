import type { AppRequest, Finding, PageCheck, Place, Reason, TestRecord } from '../src/types.ts';

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { judge } from '../src/rules.ts';

interface Row {
  name: string;
  record: Partial<TestRecord>;
  reasons: Reason[];
  /** The finding of the rule the row is about. */
  finding?: Finding;
}

const cart = 'http://127.0.0.1:4411/api/cart';
const early = { save: 'POST /api/cart', holdsAfter: false };
const click = { at: 10, kind: 'click', selector: '#add', place: place(10) };

const rows: Row[] = [
  {
    name: 'a check failed',
    record: { pageChecks: [pageCheck(18, { passed: false })] },
    reasons: ['failed-check-ignored'],
    finding: { reason: 'failed-check-ignored', place: place(18), words: 'The check at line 18 failed and the test still passed.' },
  },
  {
    name: 'only reads',
    record: { reads: [{ at: 4, kind: 'isVisible', selector: '.count' }, { at: 7, kind: 'textContent', selector: '.count' }] },
    reasons: ['no-check'],
    finding: { reason: 'no-check', words: 'Retest saw no Playwright check in the test body. It read the page 2 times.' },
  },
  {
    name: 'the last check passed too early',
    record: { pageChecks: [pageCheck(9, { early })] },
    reasons: ['checked-too-early'],
    finding: { reason: 'checked-too-early', place: place(9), words: 'The check at line 9 passed before the app answered POST /api/cart. After the answer the check no longer holds.' },
  },
  {
    name: 'every check comes before the first action',
    record: { pageChecks: [pageCheck(6)], actions: [click] },
    reasons: ['no-check'],
    finding: { reason: 'no-check', place: place(10), words: 'Retest saw no Playwright check after the click at line 10.' },
  },
  {
    name: 'the test answered its own save',
    record: { requests: [request({ answeredBy: 'test' })] },
    reasons: ['no-check', 'faked-answer'],
    finding: { reason: 'faked-answer', words: 'A test route supplied the POST response. Retest cannot tell whether the app handled the save.' },
  },
  {
    name: 'one real passed check',
    record: { pageChecks: [pageCheck(5)] },
    reasons: [],
  },
  {
    name: 'a sign-in other tests depend on',
    record: { setup: true, actions: [click] },
    reasons: [],
  },
  {
    name: 'a login assertion in a hook does not check the test body',
    record: { pageChecks: [pageCheck(5)], body: { from: 10, to: 18 }, valueChecks: [{ at: 20, ended: 21, name: 'toBe', passed: true }] },
    reasons: ['no-check'],
  },
  {
    name: 'a check and then a cleanup in an after hook',
    record: { pageChecks: [pageCheck(5)], body: { from: 0, to: 8 }, actions: [click] },
    reasons: [],
  },
  {
    name: 'a check passed early in the middle and a later check holds',
    record: { pageChecks: [pageCheck(9, { early }), pageCheck(14)] },
    reasons: [],
  },
  {
    name: 'the test answered a GET and a save to another host',
    record: {
      pageChecks: [pageCheck(5)],
      requests: [request({ method: 'GET', save: false, answeredBy: 'test' }), request({ url: 'https://payments.example.com/charge', own: false, answeredBy: 'test' })],
    },
    reasons: [],
  },
];

test('judge names every rule that applies to a passed test, in order, and nothing else', async (context) => {
  for (const row of rows) {
    await context.test(row.name, () => {
      const findings = judge(passedRecord(row.record));

      assert.deepEqual(findings.map((finding) => finding.reason), row.reasons);
      if (row.finding) {
        const reason = row.finding.reason;
        assert.deepEqual(findings.find((finding) => finding.reason === reason), row.finding);
      }
    });
  }
});

function passedRecord(change: Partial<TestRecord>): TestRecord {
  return {
    test: { id: 'cart-1', project: 'chromium', file: 'tests/cart.spec.ts', line: 3, title: ['adds a shirt to the cart'] },
    listed: 'tests/cart.spec.ts',
    status: 'passed',
    started: 0,
    ended: 100,
    body: { from: 0, to: 100 },
    actions: [],
    pageChecks: [],
    valueChecks: [],
    reads: [],
    requests: [],
    ...change,
  };
}

function place(line: number): Place {
  return { file: 'tests/cart.spec.ts', line, column: 5 };
}

/** A passed check of the cart's count. Its line is also its time, so checks run in line order. */
function pageCheck(line: number, change: Partial<PageCheck> = {}): PageCheck {
  return { at: line, ended: line, expression: 'to.have.text', selector: '.count', negated: false, passed: true, place: place(line), ...change };
}

/** A save of the cart that the app answered. */
function request(change: Partial<AppRequest>): AppRequest {
  return { at: 1, ended: 2, method: 'POST', url: cart, status: 200, own: true, save: true, answeredBy: 'app', ...change };
}
