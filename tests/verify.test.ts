import assert from 'node:assert/strict';
import { test } from 'node:test';

import { render } from '../src/report.ts';
import type { Break, Finding, Outcome, RunKind, Status, TestRecord, Verdict } from '../src/types.ts';
import { type Parts, verify } from '../src/verify.ts';

interface Row {
  /** What the row is about, for the test's name. */
  name: string;
  /** The test's title and its id. */
  title: string;
  first: Partial<TestRecord>;
  findings?: Finding[];
  plan?: Break;
  /** The test's status in its break's run. Missing: the test did not run there. */
  broken?: Status;
  verdict: Verdict;
  exitCode: 0 | 1 | 2;
  runs: RunKind[];
}

const save: Break = { kind: 'failed-save', method: 'POST', url: 'http://127.0.0.1:4411/api/cart', occurrence: 1 };
const click: Break = { kind: 'skipped-action', occurrence: 1, action: 'click', selector: '#remove', place: { file: 'tests/shop.spec.ts', line: 5, column: 3 } };

// One row for each verdict rule of the contract, in its order.
const rows: Row[] = [
  { name: 'the app stopped', title: 'checks out', first: { appUnreachable: '127.0.0.1:4411' }, verdict: 'incomplete', exitCode: 2, runs: ['first'] },
  { name: 'the test failed', title: 'applies a coupon', first: { status: 'failed' }, verdict: 'failed', exitCode: 1, runs: ['first'] },
  {
    name: 'a rule found something',
    title: 'shows the total',
    first: {},
    findings: [{ reason: 'no-check', words: 'This test checks nothing.' }],
    verdict: 'proves-nothing',
    exitCode: 1,
    runs: ['first'],
  },
  { name: 'there is nothing to break', title: 'opens empty', first: {}, verdict: 'passed', exitCode: 0, runs: ['first'] },
  { name: 'a break survived', title: 'adds an item', first: {}, plan: save, broken: 'passed', verdict: 'proves-nothing', exitCode: 1, runs: ['first', 'control', 'failed-save'] },
  {
    name: 'a break was caught',
    title: 'removes an item',
    first: {},
    plan: click,
    broken: 'failed',
    verdict: 'real-pass',
    exitCode: 0,
    runs: ['first', 'control', 'skipped-action'],
  },
  { name: 'the break never came up', title: 'keeps the item after a reload', first: {}, plan: save, verdict: 'incomplete', exitCode: 2, runs: ['first', 'control', 'failed-save'] },
];

const outcomeWords: Record<Outcome, string> = {
  'not-applied': 'The save POST /api/cart never came up in this run.',
  survived: 'The test still passed when POST /api/cart answered 500.',
  caught: 'The test failed when the click at line 5 was skipped.',
  unsure: 'The test also failed without the break, so this run shows nothing.',
};

function record(row: Row, parts: Partial<TestRecord> = {}): TestRecord {
  return {
    test: { id: row.title, project: 'chromium', file: 'tests/shop.spec.ts', line: 3 + 10 * rows.indexOf(row), title: ['cart', row.title] },
    listed: 'tests/shop.spec.ts',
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

/** Parts that play the given rows, and the kinds of the runs they were asked for. */
function fakes(chosen: Row[]): { parts: Partial<Parts>; runs: RunKind[] } {
  const runs: RunKind[] = [];
  const rowOf = ({ test }: TestRecord): Row | undefined => chosen.find((row) => row.title === test.id);
  const parts: Partial<Parts> = {
    runTests: async ({ kind, breaks }) => {
      runs.push(kind);
      const tests = chosen.flatMap((row) => {
        if (kind === 'first') return [record(row, row.first)];
        if (kind === 'control') return [record(row)];
        return row.broken && breaks?.get(row.title) === row.plan ? [record(row, { status: row.broken })] : [];
      });
      return { playwright: '1.66.0', tests };
    },
    judge: (checked) => {
      assert.equal(checked.status, 'passed');
      return rowOf(checked)?.findings ?? [];
    },
    planBreaks: (planned) => {
      const plan = rowOf(planned)?.plan;
      return plan ? [plan] : [];
    },
    outcomeOf: (plan, broken, control) => {
      const outcome: Outcome = !broken ? 'not-applied' : broken.status === 'passed' ? 'survived' : control?.status === 'passed' ? 'caught' : 'unsure';
      return { break: plan, outcome, words: outcomeWords[outcome] };
    },
    note: () => {},
  };
  return { parts, runs };
}

for (const row of rows) {
  test(`${row.verdict} when ${row.name}`, async () => {
    const { parts, runs } = fakes([row]);
    const result = await verify({ cwd: '/shop' }, parts);

    assert.deepEqual([result.tests[0]?.verdict, result.exitCode, runs], [row.verdict, row.exitCode, row.runs]);
  });
}

test('each test gets its own break with the other tests unchanged', async () => {
  const row = (title: string): Row => ({ name: title, title, first: {}, plan: click, broken: 'failed', verdict: 'real-pass', exitCode: 0, runs: [] });
  const chosen = [row('signs in'), row('adds an item')];
  const { parts } = fakes(chosen);
  const asked: string[][] = [];
  const runTests: Parts['runTests'] = async (options) => {
    if (options.breaks) asked.push([...options.breaks.keys()]);
    const run = await parts.runTests!(options);
    return options.breaks?.has('signs in') ? { ...run, tests: run.tests.filter((item) => item.test.id === 'signs in') } : run;
  };
  const result = await verify({ cwd: '/shop' }, { ...parts, runTests });

  assert.deepEqual(asked, [['signs in'], ['adds an item']]);
  assert.deepEqual(result.tests.map(({ verdict }) => verdict), ['real-pass', 'real-pass']);
});

test('one caught break cannot hide another that was never applied', async () => {
  const row: Row = { name: 'partial', title: 'partial', first: {}, plan: click, broken: 'failed', verdict: 'incomplete', exitCode: 2, runs: [] };
  const { parts } = fakes([row]);
  const result = await verify({}, { ...parts, planBreaks: () => [save, click] });
  assert.deepEqual(result.tests[0]?.breaks.map(({ outcome }) => outcome), ['not-applied', 'caught']);
  assert.equal(result.tests[0]?.verdict, 'incomplete');
  assert.equal(result.exitCode, 2);
});

test('the limit bounds simultaneous reruns and preserves serial results with a shared comparison', async () => {
  const expected = await verify({}, fakes(rows).parts);
  for (const limit of [undefined, 1, 2, 8]) {
    const { parts, runs } = fakes(rows);
    let active = 0;
    let peak = 0;
    const runTests: Parts['runTests'] = async (options) => {
      const run = await parts.runTests!(options);
      if (options.kind === 'first') return limit === undefined ? run : { ...run, concurrency: limit };
      peak = Math.max(peak, ++active);
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (options.breaks?.has('adds an item')) await new Promise<void>((resolve) => setImmediate(resolve));
      active--;
      return run;
    };
    const result = await verify({}, { ...parts, runTests });
    assert.equal(peak, Math.min(limit ?? 1, 3));
    assert.equal(runs.filter((kind) => kind === 'control').length, 1);
    assert.deepEqual(result, expected);
  }
});

test('a runner error stops queued breaks and waits for active runs to settle', async () => {
  const { parts } = fakes(rows);
  let started = 0;
  let finished = 0;
  const runTests: Parts['runTests'] = async (options) => {
    const run = await parts.runTests!(options);
    if (options.kind === 'first') return { ...run, concurrency: 2 };
    if (options.breaks) {
      if (++started === 1) throw new Error('Runner stopped.');
      await new Promise<void>((resolve) => setImmediate(resolve));
      finished++;
    }
    return run;
  };
  const result = await verify({}, { ...parts, runTests });
  assert.deepEqual([result.exitCode, result.error, result.tests, started, finished], [2, 'Runner stopped.', [], 2, 1]);
});

test('the public result omits save addresses and selectors', async () => {
  const result = await verify({}, fakes(rows).parts);
  const output = JSON.stringify(result);
  assert.equal(output.includes(save.url), false);
  assert.equal(output.includes(click.selector), false);
});

test('a run that rejects gives the error and exit code 2', async () => {
  const runTests = async (): Promise<never> => {
    throw new Error('Retest needs @playwright/test 1.66.0 or later.');
  };
  const result = await verify({ cwd: '/shop' }, { runTests, note: () => {} });

  assert.deepEqual(result, { playwright: '', tests: [], exitCode: 2, error: 'Retest needs @playwright/test 1.66.0 or later.' });
});

test('the report has one line per test, what was found under it, and a summary', async () => {
  const result = await verify({ cwd: '/shop' }, fakes(rows).parts);

  assert.equal(result.exitCode, 1);
  assert.equal(
    render(result, { color: false }),
    [
      'Incomplete      tests/shop.spec.ts:3  cart › checks out (chromium)',
      '                The app at 127.0.0.1:4411 stopped answering during the test.',
      'Failed          tests/shop.spec.ts:13  cart › applies a coupon (chromium)',
      'Proves nothing  tests/shop.spec.ts:23  cart › shows the total (chromium)',
      '                This test checks nothing.',
      'Passed          tests/shop.spec.ts:33  cart › opens empty (chromium)',
      'Proves nothing  tests/shop.spec.ts:43  cart › adds an item (chromium)',
      '                The test still passed when POST /api/cart answered 500.',
      'Real pass       tests/shop.spec.ts:53  cart › removes an item (chromium)',
      'Incomplete      tests/shop.spec.ts:63  cart › keeps the item after a reload (chromium)',
      '                The save POST /api/cart never came up in this run.',
      '',
      '7 tests: 1 real pass, 1 passed, 2 prove nothing, 2 incomplete, 1 failed.',
      '',
    ].join('\n'),
  );
});
