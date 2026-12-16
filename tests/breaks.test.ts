import assert from 'node:assert/strict';
import { test } from 'node:test';

import { outcomeOf, planBreaks } from '../src/breaks.ts';
import type { Action, AppRequest, Break, BreakResult, PageCheck, Place, TestRecord, ValueCheck } from '../src/types.ts';

const cart = 'http://127.0.0.1:4411/api/cart';
const orders = 'http://127.0.0.1:4411/api/orders';

function record(parts: Partial<TestRecord>): TestRecord {
  return {
    test: { id: 'cart-1', project: 'chromium', file: 'cart.spec.ts', line: 3, title: ['adds an item'] },
    listed: 'cart.spec.ts',
    status: 'passed',
    started: 0,
    ended: 100,
    body: { from: 0, to: 100 },
    actions: [],
    pageChecks: [],
    valueChecks: [],
    reads: [],
    requests: [],
    ...parts,
  };
}

function save(at: number, url: string, parts: Partial<AppRequest> = {}): AppRequest {
  return { at, ended: at + 2, method: 'POST', url, status: 200, own: true, save: true, answeredBy: 'app', ...parts };
}

function click(at: number, line: number): Action {
  return { at, kind: 'click', selector: `#button-${line}`, place: place(line) };
}

function place(line: number): Place {
  return { file: 'cart.spec.ts', line, column: 9 };
}

function pageCheck(ended: number): PageCheck {
  return { at: ended - 1, ended, place: place(ended), expression: 'to.have.text', selector: '#total', negated: false, passed: true };
}

function valueCheck(ended: number): ValueCheck {
  return { at: ended - 1, ended, name: 'toBe', passed: true };
}

const plans: { name: string; record: Partial<TestRecord>; breaks: Break[] }[] = [
  {
    name: 'the last own save before the last passed check is chosen',
    record: { requests: [save(10, cart), save(20, orders)], pageChecks: [pageCheck(30)] },
    breaks: [{ kind: 'failed-save', method: 'POST', url: orders, occurrence: 1 }],
  },
  {
    name: 'a save after the last passed check is not chosen',
    record: { requests: [save(10, cart), save(40, orders)], pageChecks: [pageCheck(30)] },
    breaks: [{ kind: 'failed-save', method: 'POST', url: cart, occurrence: 1 }],
  },
  {
    name: 'a save the test answered itself is not chosen',
    record: { requests: [save(10, cart), save(20, orders, { answeredBy: 'test' })], pageChecks: [pageCheck(30)] },
    breaks: [{ kind: 'failed-save', method: 'POST', url: cart, occurrence: 1 }],
  },
  {
    name: 'a save to another host is not chosen',
    record: { requests: [save(10, cart), save(20, 'https://stats.example.com/hit', { own: false })], pageChecks: [pageCheck(30)] },
    breaks: [{ kind: 'failed-save', method: 'POST', url: cart, occurrence: 1 }],
  },
  {
    name: 'the second of two equal saves before the check gets occurrence 2',
    record: { requests: [save(10, cart), save(20, cart), save(40, cart)], pageChecks: [pageCheck(30)] },
    breaks: [{ kind: 'failed-save', method: 'POST', url: cart, occurrence: 2 }],
  },
  {
    name: 'the last action before the last passed check is chosen, also when that check is a value check',
    record: { actions: [click(10, 4), click(20, 5), click(40, 6)], pageChecks: [pageCheck(15)], valueChecks: [valueCheck(30)] },
    breaks: [{ kind: 'skipped-action', occurrence: 1, action: 'click', selector: '#button-5', place: place(5) }],
  },
  {
    name: 'the second click at the same place gets occurrence 2, whatever else the test clicked',
    record: { actions: [click(5, 4), click(10, 5), click(20, 5)], pageChecks: [pageCheck(30)] },
    breaks: [{ kind: 'skipped-action', occurrence: 2, action: 'click', selector: '#button-5', place: place(5) }],
  },
  {
    name: 'a sign-in before the test is not broken',
    record: { body: { from: 25, to: 100 }, actions: [click(10, 4)], requests: [save(20, cart)], pageChecks: [pageCheck(30)] },
    breaks: [],
  },
];

test('planBreaks: a part of the address that is new in each run is *', () => {
  const first = record({ requests: [save(10, 'http://127.0.0.1:4411/users/ann/notes/new')], pageChecks: [pageCheck(30)] });
  const again = record({ requests: [save(10, 'http://127.0.0.1:4411/users/bob/notes/new')] });
  assert.deepEqual(planBreaks(first, again), [{ kind: 'failed-save', method: 'POST', url: 'http://127.0.0.1:4411/users/*/notes/new', occurrence: 1 }]);
});

for (const row of plans) {
  test(`planBreaks: ${row.name}`, () => {
    assert.deepEqual(planBreaks(record(row.record)), row.breaks);
  });
}

const failedSave: Break = { kind: 'failed-save', method: 'POST', url: cart, occurrence: 1 };
const skippedClick: Break = { kind: 'skipped-action', occurrence: 1, action: 'click', selector: '#button-5', place: place(5) };

function run(plan: Break, parts: Partial<TestRecord>): TestRecord {
  return record({ applied: { break: plan, at: 50 }, ...parts });
}

interface OutcomeRow {
  name: string;
  plan: Break;
  broken: TestRecord | undefined;
  control: TestRecord | undefined;
  result: Omit<BreakResult, 'break'>;
}

const passed = record({ pageChecks: [pageCheck(60)] });
const failed = { ...run(failedSave, { status: 'failed', pageChecks: [{ ...pageCheck(60), passed: false }] }), failure: place(60) };
const uncertain: OutcomeRow['result'] = { outcome: 'unsure', words: 'Retest could not match the failure to a check that passed in both unchanged runs.' };
const outcomes: OutcomeRow[] = [
  {
    name: 'a break that was never applied is not-applied',
    plan: failedSave,
    broken: record({ status: 'passed', applied: { break: failedSave } }),
    control: undefined,
    result: { outcome: 'not-applied', words: 'The POST request never came up in this run.' },
  },
  {
    name: 'a test with no record in the break run is not-applied',
    plan: failedSave,
    broken: undefined,
    control: undefined,
    result: { outcome: 'not-applied', words: 'The test did not run in this run, so the break was not tried.' },
  },
  {
    name: 'a test skipped in the break run is not-applied',
    plan: skippedClick,
    broken: record({ status: 'skipped', applied: { break: skippedClick } }),
    control: undefined,
    result: { outcome: 'not-applied', words: 'The test did not run in this run, so the break was not tried.' },
  },
  {
    name: 'a run where the app stopped answering is unsure',
    plan: failedSave,
    broken: run(failedSave, { status: 'failed', appUnreachable: '127.0.0.1:4411' }),
    control: record({ status: 'passed' }),
    result: { outcome: 'unsure', words: 'The app stopped answering in this run.' },
  },
  {
    name: 'a successful retry makes the outcome uncertain',
    plan: failedSave,
    broken: run(failedSave, { requests: [save(45, cart, { answeredBy: 'retest', status: 500 }), save(55, cart, { failed: true })] }),
    control: passed,
    result: { outcome: 'unsure', words: 'The app accepted another request to the same address after the 500. The save may have recovered.' },
  },
  {
    name: 'a test that still passed survived',
    plan: skippedClick,
    broken: run(skippedClick, { status: 'passed' }),
    control: passed,
    result: { outcome: 'survived', words: 'The test still passed when the click at line 5 was skipped.' },
  },
  {
    name: 'a test that failed and passed again without the break caught it',
    plan: failedSave,
    broken: failed,
    control: passed,
    result: { outcome: 'caught', words: 'The check at line 60 failed when the POST request answered 500.' },
  },
  {
    name: 'a failure outside a check cannot catch a break',
    plan: skippedClick,
    broken: run(skippedClick, { status: 'failed', pageChecks: [pageCheck(60)] }),
    control: passed,
    result: uncertain,
  },
  {
    name: 'a check absent from the control cannot catch a break',
    plan: failedSave,
    broken: failed,
    control: record({ pageChecks: [pageCheck(70)] }),
    result: uncertain,
  },
  {
    name: 'a failed check before the break cannot catch it',
    plan: failedSave,
    broken: { ...failed, applied: { break: failedSave, at: 65 } },
    control: passed,
    result: uncertain,
  },
  {
    name: 'a test that also failed without the break is unsure',
    plan: skippedClick,
    broken: run(skippedClick, { status: 'failed' }),
    control: record({ status: 'failed' }),
    result: { outcome: 'unsure', words: 'The test did not pass the unchanged comparison.' },
  },
];

for (const row of outcomes) {
  test(`outcomeOf: ${row.name}`, () => {
    assert.deepEqual(outcomeOf(row.plan, row.broken, row.control, passed), { break: row.plan, ...row.result });
  });
}
