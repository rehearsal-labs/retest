import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { render, renderHtml } from '../src/report.ts';
import type { Simulation, Finding, SimulationOutcome, RunKind, PlaywrightStatus, TestRecord, Verdict } from '../src/types.ts';
import { type Parts, verify } from '../src/verify.ts';

interface Row {
  /** What the row is about, for the test's name. */
  name: string;
  /** The test's title and its id. */
  title: string;
  first: Partial<TestRecord>;
  findings?: Finding[];
  plan?: Simulation;
  /** The test's status in its simulation's run. Missing: the test did not run there. */
  broken?: PlaywrightStatus;
  verdict: Verdict;
  exitCode: 0 | 1 | 2;
  runs: RunKind[];
}

const save: Simulation = { kind: 'failed-request', method: 'POST', url: 'http://127.0.0.1:4411/api/cart', occurrence: 1 };
const click: Simulation = { kind: 'skipped-action', occurrence: 1, action: 'click', selector: '#remove', location: { file: 'tests/shop.spec.ts', line: 5, column: 3 } };

// One row for each verdict rule of the contract, in its order.
const rows: Row[] = [
  { name: 'the app stopped', title: 'checks out', first: { appUnreachable: '127.0.0.1:4411' }, verdict: 'inconclusive', exitCode: 2, runs: ['initial'] },
  { name: 'the test failed', title: 'applies a coupon', first: { status: 'failed' }, verdict: 'failed', exitCode: 1, runs: ['initial'] },
  {
    name: 'a rule found something',
    title: 'shows the total',
    first: {},
    findings: [{ code: 'missing-assertion', message: 'Retest detected no Playwright checks in the test body.' }],
    verdict: 'needs-attention',
    exitCode: 1,
    runs: ['initial'],
  },
  { name: 'there is no eligible simulation', title: 'opens empty', first: {}, verdict: 'no-simulation', exitCode: 0, runs: ['initial'] },
  { name: 'a test missed a simulation', title: 'adds an item', first: {}, plan: save, broken: 'passed', verdict: 'needs-attention', exitCode: 1, runs: ['initial', 'comparison', 'failed-request'] },
  {
    name: 'a test detected a simulation',
    title: 'removes an item',
    first: {},
    plan: click,
    broken: 'failed',
    verdict: 'verified',
    exitCode: 0,
    runs: ['initial', 'comparison', 'skipped-action'],
  },
  { name: 'the simulation never came up', title: 'keeps the item after a reload', first: {}, plan: save, verdict: 'inconclusive', exitCode: 2, runs: ['initial', 'comparison', 'failed-request'] },
];

const outcomeMessages: Record<SimulationOutcome, string> = {
  'not-applied': 'Retest could not confirm the simulated failure for the POST request.',
  missed: 'The test passed despite a simulated HTTP 500 response to the POST request.',
  detected: 'The test failed when the click at line 5 was skipped.',
  inconclusive: 'The test did not pass the comparison run.',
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
    runTests: async ({ kind, simulations }) => {
      runs.push(kind);
      const tests = chosen.flatMap((row) => {
        if (kind === 'initial') return [record(row, row.first)];
        if (kind === 'comparison') return [record(row)];
        return row.broken && simulations?.get(row.title) === row.plan ? [record(row, { status: row.broken })] : [];
      });
      return { playwright: '1.66.0', tests };
    },
    judge: (checked) => {
      assert.equal(checked.status, 'passed');
      return rowOf(checked)?.findings ?? [];
    },
    planSimulations: (planned) => {
      const plan = rowOf(planned)?.plan;
      return plan ? [plan] : [];
    },
    outcomeOf: (plan, broken, control) => {
      const outcome: SimulationOutcome = !broken ? 'not-applied' : broken.status === 'passed' ? 'missed' : control?.status === 'passed' ? 'detected' : 'inconclusive';
      return { simulation: plan, outcome, message: outcomeMessages[outcome] };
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

test('each test gets its own simulation with the other tests unchanged', async () => {
  const row = (title: string): Row => ({ name: title, title, first: {}, plan: click, broken: 'failed', verdict: 'verified', exitCode: 0, runs: [] });
  const chosen = [row('signs in'), row('adds an item')];
  const { parts } = fakes(chosen);
  const asked: string[][] = [];
  const runTests: Parts['runTests'] = async (options) => {
    if (options.simulations) asked.push([...options.simulations.keys()]);
    const run = await parts.runTests!(options);
    return options.simulations?.has('signs in') ? { ...run, tests: run.tests.filter((item) => item.test.id === 'signs in') } : run;
  };
  const result = await verify({ cwd: '/shop' }, { ...parts, runTests });

  assert.deepEqual(asked, [['signs in'], ['adds an item']]);
  assert.deepEqual(result.tests.map(({ verdict }) => verdict), ['verified', 'verified']);
});

test('one detected simulation cannot hide another that was never applied', async () => {
  const row: Row = { name: 'partial', title: 'partial', first: {}, plan: click, broken: 'failed', verdict: 'inconclusive', exitCode: 2, runs: [] };
  const { parts } = fakes([row]);
  const result = await verify({}, { ...parts, planSimulations: () => [save, click] });
  assert.deepEqual(result.tests[0]?.simulations.map(({ outcome }) => outcome), ['not-applied', 'detected']);
  assert.equal(result.tests[0]?.verdict, 'inconclusive');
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
      if (options.kind === 'initial') return limit === undefined ? run : { ...run, concurrency: limit };
      peak = Math.max(peak, ++active);
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (options.simulations?.has('adds an item')) await new Promise<void>((resolve) => setImmediate(resolve));
      active--;
      return run;
    };
    const result = await verify({}, { ...parts, runTests });
    assert.equal(peak, Math.min(limit ?? 1, 3));
    assert.equal(runs.filter((kind) => kind === 'comparison').length, 1);
    assert.deepEqual(result, expected);
  }
});

test('a runner error stops queued simulations and waits for active runs to settle', async () => {
  const { parts } = fakes(rows);
  let started = 0;
  let finished = 0;
  const runTests: Parts['runTests'] = async (options) => {
    const run = await parts.runTests!(options);
    if (options.kind === 'initial') return { ...run, concurrency: 2 };
    if (options.simulations) {
      if (++started === 1) throw new Error('Runner stopped.');
      await new Promise<void>((resolve) => setImmediate(resolve));
      finished++;
    }
    return run;
  };
  const result = await verify({}, { ...parts, runTests });
  assert.deepEqual([result.exitCode, result.error, result.tests, started, finished], [2, 'Verification stopped. Check the project setup and file permissions.', [], 2, 1]);
});

test('the public result omits save addresses and selectors', async () => {
  const result = await verify({}, fakes(rows).parts);
  const output = JSON.stringify(result);
  assert.equal(output.includes(save.url), false);
  assert.equal(output.includes(click.selector), false);
});

test('a run that rejects keeps private runner details out of the error and exits with code 2', async () => {
  const runTests = async (): Promise<never> => {
    throw new Error('Private runner details.');
  };
  const result = await verify({ cwd: '/shop' }, { runTests, note: () => {} });

  assert.deepEqual(result, { playwright: '', tests: [], exitCode: 2, error: 'Verification stopped. Check the project setup and file permissions.' });
});

test('the report has one line per test, what was found under it, and a summary', async () => {
  const result = await verify({ cwd: '/shop' }, fakes(rows).parts);

  assert.equal(result.exitCode, 1);
  assert.equal(
    render(result, { color: false }),
    [
      'Inconclusive     tests/shop.spec.ts:3  cart › checks out (chromium)',
      '                 The application was unavailable during verification.',
      'Test failed      tests/shop.spec.ts:13  cart › applies a coupon (chromium)',
      '                 Failure phase: unknown. Test body executed: unknown.',
      'Needs attention  tests/shop.spec.ts:23  cart › shows the total (chromium)',
      '                 Retest detected no Playwright checks in the test body.',
      'No simulation    tests/shop.spec.ts:33  cart › opens empty (chromium)',
      'Needs attention  tests/shop.spec.ts:43  cart › adds an item (chromium)',
      '                 The test passed despite a simulated HTTP 500 response to the POST request.',
      'Verified         tests/shop.spec.ts:53  cart › removes an item (chromium)',
      'Inconclusive     tests/shop.spec.ts:63  cart › keeps the item after a reload (chromium)',
      '                 Retest could not confirm the simulated failure for the POST request.',
      '',
      '7 tests evaluated: 1 verified, 1 without simulations, 2 need attention, 2 inconclusive, 1 test failed.',
      '',
    ].join('\n'),
  );
});

test('the HTML report puts problems first and only shows escaped, public evidence', async () => {
  const result = await verify({}, fakes(rows).parts);
  const failed = result.tests.find((item) => item.verdict === 'failed')!;
  failed.test.title = ['</summary><script>bad()</script>'];
  failed.test.project = 'A & B';
  failed.findings.push({ code: 'missing-assertion', message: '<img src=x>', location: { file: '<file>', line: 4, column: 2 } });
  const html = renderHtml(result);
  assert.match(html, /<h1>7 tests evaluated<\/h1>/);
  assert.match(html, /class="gray"><strong>1<\/strong>No simulation/);
  assert.match(html, /Playwright · Passed/);
  assert.equal(html.match(/<details /g)?.length, rows.length);
  assert.ok(html.indexOf('&lt;script&gt;') < html.indexOf('shows the total'));
  assert.ok(html.indexOf('shows the total') < html.indexOf('checks out'));
  assert.ok(html.indexOf('checks out') < html.indexOf('opens empty'));
  for (const text of ['A &amp; B', '&lt;img src=x&gt;', '&lt;file&gt;:4:2', 'Skipped action · Detected', 'tests/shop.spec.ts:5:3', 'Failed request · Missed']) {
    assert.ok(html.includes(text), text);
  }
  assert.doesNotMatch(html, /<script|<img|#remove|127\.0\.0\.1:4411\/api/);
  assert.equal(html.split(outcomeMessages.missed).length, 2);
  const stopped = renderHtml({ playwright: '', tests: [], error: 'private runner details', exitCode: 2 });
  assert.match(stopped, /Verification stopped/);
  assert.doesNotMatch(stopped, /private runner details/);
});

test('the CLI keeps setup interactive and suggests only real files after verification', (context) => {
  const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
  const cwd = mkdtempSync(fileURLToPath(new URL('./fixtures/cli-', import.meta.url)));
  context.after(() => rmSync(cwd, { recursive: true, force: true }));
  const command = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], {
    cwd, encoding: 'utf8', env: { ...process.env, CI: '1' },
  });
  const help = command();
  assert.equal(help.status, 0);
  assert.equal(help.stdout, command('--help').stdout);
  assert.match(help.stdout, /npx retest init/);
  assert.match(help.stdout, /npx retest verify/);
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
  assert.equal(command('--version').stdout, version + '\n');
  const init = command('init');
  assert.equal(init.status, 2);
  assert.match(init.stdout, /Next steps[\s\S]*npx retest verify/);
  assert.doesNotMatch(init.stdout, /index\.html/);

  writeFileSync(path.join(cwd, 'playwright.config.js'), "export default { outputDir: './results' };");
  writeFileSync(path.join(cwd, 'cart test.spec.js'), `
    import { test, expect } from '@playwright/test';
    test('weak', async () => {});
    test('strong', async () => { expect(1).toBe(1); });
  `);
  const weak = command('verify', '--grep', 'weak');
  assert.equal(weak.status, 1, weak.stderr);
  assert.match(weak.stdout, /Next steps\n  Add an assertion[^\n]*\n  npx retest verify 'cart test\.spec\.js:3'\n  Open retest-report\/index\.html\.\n$/);
  assert.doesNotMatch(weak.stdout, /strong|Install Retest/);
  const retry = command('verify', 'cart test.spec.js:3');
  assert.equal(retry.status, 1);
  assert.match(retry.stdout, /1 test evaluated: 1 needs attention/);

  const report = path.join(cwd, 'retest-report');
  writeFileSync(path.join(cwd, 'private.spec.js'), `
    import { test } from '@playwright/test';
    test.use({ trace: 'on', screenshot: 'on', video: 'on' });
    test('private token=sample-marker', async ({ page }, info) => {
      await page.setContent('<input value="sample-marker">');
      console.error('sample-marker');
      await info.attach('private', { body: 'sample-marker' });
      throw new Error('sample-marker');
    });
  `);
  const failed = command('verify', 'private.spec.js', '--trace=on', '--output=private-results');
  const html = readFileSync(path.join(report, 'index.html'), 'utf8');
  assert.equal(failed.status, 1, failed.stderr);
  for (const output of [failed.stdout, html]) assert.match(output, /Failure phase: test body. Test body executed: yes/);
  assert.doesNotMatch(failed.stdout + failed.stderr + html, /sample-marker/);
  assert.equal(existsSync(path.join(cwd, 'private-results')), false);
  assert.equal(existsSync(path.join(cwd, 'results')), false);

  rmSync(report, { recursive: true });
  mkdirSync(path.join(report, 'index.html'), { recursive: true });
  const passed = command('verify', '--grep', 'strong');
  assert.equal(passed.status, 0, passed.stderr);
  assert.match(passed.stdout, /Next steps[\s\S]*npx retest verify 'cart test\.spec\.js:4'/);
  assert.doesNotMatch(passed.stdout + passed.stderr, /retest-report\/index.html/);
  const empty = command('verify', '--grep', 'no-match');
  assert.equal(empty.status, 2);
  assert.match(empty.stderr, /playwright test --list/);
  assert.match(empty.stdout, /Next steps[\s\S]*npx retest verify/);
});
