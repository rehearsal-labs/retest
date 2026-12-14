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
const early = { save: `POST ${cart}`, holdsAfter: false };
const absent = { expression: 'to.be.hidden', absence: true, matchedNothing: true } as const;

const rows: Row[] = [
  {
    name: 'the app stopped answering',
    record: { appUnreachable: '127.0.0.1:4411' },
    reasons: ['app-stopped', 'no-check'],
    finding: { reason: 'app-stopped', words: 'The app at 127.0.0.1:4411 stopped answering during the test.' },
  },
  {
    name: 'a check failed',
    record: { pageChecks: [pageCheck(18, { passed: false })] },
    reasons: ['failed-check-ignored', 'no-check'],
    finding: { reason: 'failed-check-ignored', place: place(18), words: 'The check at line 18 failed and the test still passed.' },
  },
  {
    name: 'only reads',
    record: { reads: [{ at: 4, kind: 'isVisible', selector: '.count' }, { at: 7, kind: 'textContent', selector: '.count' }] },
    reasons: ['no-check'],
    finding: { reason: 'no-check', words: 'This test checks nothing. It read the page 2 times and decided nothing with a check.' },
  },
  {
    name: 'the last check passed too early',
    record: { pageChecks: [pageCheck(9, { early })] },
    reasons: ['checked-too-early'],
    finding: { reason: 'checked-too-early', place: place(9), words: `The check at line 9 passed before the app answered POST ${cart}. After the answer the check no longer holds.` },
  },
  {
    name: 'every check matched nothing',
    record: { pageChecks: [pageCheck(6, absent)] },
    reasons: ['matched-nothing'],
    finding: { reason: 'matched-nothing', place: place(6), words: 'The locator at line 6 matched nothing, and the test never used it for anything else.' },
  },
  {
    name: 'the test answered its own save',
    record: { requests: [request({ answeredBy: 'test' })] },
    reasons: ['no-check', 'faked-answer'],
    finding: { reason: 'faked-answer', words: `The test answered POST ${cart} itself, so the app never handled the save.` },
  },
  {
    name: 'one real passed check',
    record: { pageChecks: [pageCheck(5)] },
    reasons: [],
  },
  {
    name: 'an absence check that matched nothing beside a real check',
    record: { pageChecks: [pageCheck(5, absent), pageCheck(8)] },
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
    status: 'passed',
    started: 0,
    ended: 100,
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
  return { at: line, ended: line, expression: 'to.have.text', selector: '.count', negated: false, passed: true, place: place(line), absence: false, ...change };
}

/** A save of the cart that the app answered. */
function request(change: Partial<AppRequest>): AppRequest {
  return { at: 1, ended: 2, method: 'POST', url: cart, status: 200, own: true, save: true, answeredBy: 'app', ...change };
}
