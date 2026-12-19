import assert from 'node:assert/strict';
import { test } from 'node:test';

import { outcomeOf, planSimulations } from '../src/breaks.ts';
import type { Action, AppRequest, Simulation, SimulationResult, PageCheck, SourceLocation, TestRecord, ValueCheck } from '../src/types.ts';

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
  return { at, kind: 'click', selector: `#button-${line}`, location: location(line) };
}

function location(line: number): SourceLocation {
  return { file: 'cart.spec.ts', line, column: 9 };
}

function pageCheck(ended: number): PageCheck {
  return { at: ended - 1, ended, location: location(ended), expression: 'to.have.text', selector: '#total', negated: false, passed: true };
}

function valueCheck(ended: number): ValueCheck {
  return { at: ended - 1, ended, name: 'toBe', passed: true };
}

const plans: { name: string; record: Partial<TestRecord>; simulations: Simulation[] }[] = [
  {
    name: 'the last own save before the last passed check is chosen',
    record: { requests: [save(10, cart), save(20, orders)], pageChecks: [pageCheck(30)] },
    simulations: [{ kind: 'failed-request', method: 'POST', url: orders, occurrence: 1 }],
  },
  {
    name: 'a save after the last passed check is not chosen',
    record: { requests: [save(10, cart), save(40, orders)], pageChecks: [pageCheck(30)] },
    simulations: [{ kind: 'failed-request', method: 'POST', url: cart, occurrence: 1 }],
  },
  {
    name: 'a save the test answered itself is not chosen',
    record: { requests: [save(10, cart), save(20, orders, { answeredBy: 'test' })], pageChecks: [pageCheck(30)] },
    simulations: [{ kind: 'failed-request', method: 'POST', url: cart, occurrence: 1 }],
  },
  {
    name: 'a save to another host is not chosen',
    record: { requests: [save(10, cart), save(20, 'https://stats.example.com/hit', { own: false })], pageChecks: [pageCheck(30)] },
    simulations: [{ kind: 'failed-request', method: 'POST', url: cart, occurrence: 1 }],
  },
  {
    name: 'the second of two equal saves before the check gets occurrence 2',
    record: { requests: [save(10, cart), save(20, cart), save(40, cart)], pageChecks: [pageCheck(30)] },
    simulations: [{ kind: 'failed-request', method: 'POST', url: cart, occurrence: 2 }],
  },
  {
    name: 'the last action before the last passed check is chosen, also when that check is a value check',
    record: { actions: [click(10, 4), click(20, 5), click(40, 6)], pageChecks: [pageCheck(15)], valueChecks: [valueCheck(30)] },
    simulations: [{ kind: 'skipped-action', occurrence: 1, action: 'click', selector: '#button-5', location: location(5) }],
  },
  {
    name: 'the second click at the same location gets occurrence 2, whatever else the test clicked',
    record: { actions: [click(5, 4), click(10, 5), click(20, 5)], pageChecks: [pageCheck(30)] },
    simulations: [{ kind: 'skipped-action', occurrence: 2, action: 'click', selector: '#button-5', location: location(5) }],
  },
  {
    name: 'a sign-in before the test is not broken',
    record: { body: { from: 25, to: 100 }, actions: [click(10, 4)], requests: [save(20, cart)], pageChecks: [pageCheck(30)] },
    simulations: [],
  },
];

test('planSimulations: a part of the address that is new in each run is *', () => {
  const first = record({ requests: [save(10, 'http://127.0.0.1:4411/users/ann/notes/new')], pageChecks: [pageCheck(30)] });
  const again = record({ requests: [save(10, 'http://127.0.0.1:4411/users/bob/notes/new')] });
  assert.deepEqual(planSimulations(first, again), [{ kind: 'failed-request', method: 'POST', url: 'http://127.0.0.1:4411/users/*/notes/new', occurrence: 1 }]);
});

for (const row of plans) {
  test(`planSimulations: ${row.name}`, () => {
    assert.deepEqual(planSimulations(record(row.record)), row.simulations);
  });
}

const failedRequest: Simulation = { kind: 'failed-request', method: 'POST', url: cart, occurrence: 1 };
const skippedClick: Simulation = { kind: 'skipped-action', occurrence: 1, action: 'click', selector: '#button-5', location: location(5) };

function run(plan: Simulation, parts: Partial<TestRecord>): TestRecord {
  return record({ applied: { simulation: plan, at: 50 }, ...parts });
}

interface OutcomeRow {
  name: string;
  plan: Simulation;
  broken: TestRecord | undefined;
  control: TestRecord | undefined;
  result: Omit<SimulationResult, 'simulation'>;
}

const passed = record({ pageChecks: [pageCheck(60)] });
const failed = { ...run(failedRequest, { status: 'failed', pageChecks: [{ ...pageCheck(60), passed: false }] }), failure: location(60) };
const uncertain: OutcomeRow['result'] = { outcome: 'inconclusive', message: 'Retest could not match this failure to a check that passed in both the initial and comparison runs.' };
const outcomes: OutcomeRow[] = [
  {
    name: 'a simulation that was never applied is not-applied',
    plan: failedRequest,
    broken: record({ status: 'passed', applied: { simulation: failedRequest } }),
    control: undefined,
    result: { outcome: 'not-applied', message: 'Retest could not confirm the simulated failure for the POST request.' },
  },
  {
    name: 'a test with no record in the simulation run is not-applied',
    plan: failedRequest,
    broken: undefined,
    control: undefined,
    result: { outcome: 'not-applied', message: 'The test didn\'t run. Retest couldn\'t apply the simulation.' },
  },
  {
    name: 'a test skipped in the simulation run is not-applied',
    plan: skippedClick,
    broken: record({ status: 'skipped', applied: { simulation: skippedClick } }),
    control: undefined,
    result: { outcome: 'not-applied', message: 'The test didn\'t run. Retest couldn\'t apply the simulation.' },
  },
  {
    name: 'a run where the app stopped answering is inconclusive',
    plan: failedRequest,
    broken: run(failedRequest, { status: 'failed', appUnreachable: '127.0.0.1:4411' }),
    control: record({ status: 'passed' }),
    result: { outcome: 'inconclusive', message: 'The application was unavailable during the simulation.' },
  },
  {
    name: 'a successful retry makes the outcome uncertain',
    plan: failedRequest,
    broken: run(failedRequest, { requests: [save(45, cart, { answeredBy: 'retest', status: 500 }), save(55, cart, { failed: true })] }),
    control: passed,
    result: { outcome: 'inconclusive', message: 'A later request to the same address succeeded. The application may have recovered from the simulated HTTP 500 response.' },
  },
  {
    name: 'a test that still passed missed',
    plan: skippedClick,
    broken: run(skippedClick, { status: 'passed' }),
    control: passed,
    result: { outcome: 'missed', message: 'The test passed even when Retest skipped the click on line 5.' },
  },
  {
    name: 'a test that failed and passed again without the simulation detected it',
    plan: failedRequest,
    broken: failed,
    control: passed,
    result: { outcome: 'detected', message: 'The check on line 60 failed after Retest simulated an HTTP 500 response to the POST request.' },
  },
  {
    name: 'a failure outside a check cannot catch a simulation',
    plan: skippedClick,
    broken: run(skippedClick, { status: 'failed', pageChecks: [pageCheck(60)] }),
    control: passed,
    result: uncertain,
  },
  {
    name: 'a check absent from the control cannot catch a simulation',
    plan: failedRequest,
    broken: failed,
    control: record({ pageChecks: [pageCheck(70)] }),
    result: uncertain,
  },
  {
    name: 'a failed check before the simulation cannot catch it',
    plan: failedRequest,
    broken: { ...failed, applied: { simulation: failedRequest, at: 65 } },
    control: passed,
    result: uncertain,
  },
  {
    name: 'a test that also failed without the simulation is inconclusive',
    plan: skippedClick,
    broken: run(skippedClick, { status: 'failed' }),
    control: record({ status: 'failed' }),
    result: { outcome: 'inconclusive', message: 'The test did not pass the comparison run.' },
  },
];

for (const row of outcomes) {
  test(`outcomeOf: ${row.name}`, () => {
    assert.deepEqual(outcomeOf(row.plan, row.broken, row.control, passed), { simulation: row.plan, ...row.result });
  });
}
