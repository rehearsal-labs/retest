import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import type { FindingCode, VerificationResult, Verdict } from '../src/types.ts';
import { verify } from '../src/verify.ts';

const shop = fileURLToPath(new URL('fixtures/shop/', import.meta.url));
const projects = ['chromium', 'firefox', 'webkit'];

interface Seen {
  verdict: Verdict;
  reasons: FindingCode[];
  /** Each simulation's kind and outcome. */
  simulations: string[];
}

const eight: Record<string, Seen> = {
  A: { verdict: 'needs-attention', reasons: ['missing-assertion'], simulations: [] },
  B: {
    verdict: 'needs-attention',
    reasons: ['undetected-request-failure', 'undetected-skipped-action'],
    simulations: ['failed-request missed', 'skipped-action missed'],
  },
  C: { verdict: 'needs-attention', reasons: ['ignored-assertion-failure'], simulations: [] },
  D: { verdict: 'needs-attention', reasons: ['undetected-skipped-action'], simulations: ['skipped-action missed'] },
  F: { verdict: 'needs-attention', reasons: ['premature-assertion'], simulations: [] },
  G: {
    verdict: 'needs-attention',
    reasons: ['undetected-request-failure', 'undetected-skipped-action'],
    simulations: ['failed-request missed', 'skipped-action missed'],
  },
  H: { verdict: 'verified', reasons: [], simulations: ['failed-request detected', 'skipped-action detected'] },
  I: { verdict: 'verified', reasons: [], simulations: ['failed-request detected', 'skipped-action detected'] },
};
// The sign-in is broken too, and the test that needs it still gets its own simulations.
const sharedLogin: Record<string, Seen> = {
  'sign-in J': { verdict: 'verified', reasons: [], simulations: ['failed-request detected', 'skipped-action detected'] },
  'signed-in K': { verdict: 'verified', reasons: [], simulations: ['failed-request detected', 'skipped-action detected'] },
  'signed-in L': { verdict: 'no-simulation', reasons: [], simulations: [] },
};
const killed: Seen = { verdict: 'inconclusive', reasons: ['application-unavailable'], simulations: [] };

/** The result by project and the test's letter, so it compares whole against what each test should get. */
function seen(result: VerificationResult): { error?: string; exitCode: number; tests: Record<string, Seen> } {
  const tests: Record<string, Seen> = {};
  for (const { test: key, verdict, findings, simulations } of result.tests) {
    tests[`${key.project} ${key.title.at(-1)?.[0] ?? ''}`] = {
      verdict,
      reasons: findings.map(({ code }) => code),
      simulations: simulations.map(({ simulation: plan, outcome }) => `${plan.kind} ${outcome}`),
    };
  }
  return { ...(result.error !== undefined && { error: result.error }), exitCode: result.exitCode, tests };
}

test('verify gives each shop test its verdict in three browsers', async (context) => {
  const expected: Record<string, Seen> = { ...sharedLogin };
  for (const project of projects) for (const [letter, verdict] of Object.entries(eight)) expected[`${project} ${letter}`] = verdict;
  const start = performance.now();
  const result = await verify({ cwd: shop, args: ['--grep-invert', 'shop killed'] });
  context.diagnostic(`The shop comparison took ${Math.round(performance.now() - start)} ms.`);
  assert.deepEqual(seen(result), { exitCode: 1, tests: expected });

  // E stops the shop, and the shop's port is fixed: one call per project, one after the other.
  for (const project of projects) {
    const result = await verify({ cwd: shop, args: [`--project=${project}`, '--grep', 'shop killed'] });
    assert.deepEqual(seen(result), { exitCode: 2, tests: { [`${project} E`]: killed } });
  }
});

test('selector waits observe conditions and direct keyboard input can be skipped without revealing it', async (context) => {
  const cwd = await mkdtemp(path.join(shop, '..', 'input-'));
  context.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(path.join(cwd, 'input.spec.js'), `
    import { test, expect } from '@playwright/test';
    test.beforeEach(async ({ page }) => {
      await page.setContent('<input autofocus><h1>Editor</h1>');
      await page.waitForSelector('input');
      await page.locator('input').focus();
    });
    test('A checks a visible warning', async ({ page }) => {
      await page.waitForSelector('h1');
    });
    test('B checks nothing after setup', async () => {});
    test('C ignores a timeout', async ({ page }) => {
      await page.waitForSelector('aside', { timeout: 100 }).catch(() => {});
    });
    test('D checks typed text', async ({ page }) => {
      await page.keyboard.type('test input');
      await expect(page.locator('input')).toHaveValue('test input', { timeout: 500 });
    });
    test('E does not check the shortcut', async ({ page }) => {
      await page.keyboard.press('Shift+X');
      await expect(page.locator('h1')).toHaveText('Editor');
    });
    test('F checks the second key from a helper', async ({ page }) => {
      const press = () => page.keyboard.press('x');
      await press();
      await press();
      expect(await page.locator('input').inputValue()).toBe('xx');
    });
    test('G waits after a key press', async ({ page }) => {
      await page.locator('input').evaluate(input => input.oninput = () => input.className = 'changed');
      await page.keyboard.insertText('sample text');
      await page.locator('.changed').waitFor({ timeout: 500 });
    });
  `);
  const result = await verify({ cwd, args: ['--workers=1', `--output=${path.join(cwd, 'results')}`] });
  assert.deepEqual(result.tests.map(({ verdict, simulations }) => {
    const attempt = simulations[0];
    const plan = attempt?.simulation;
    return plan?.kind === 'skipped-action' ? [verdict, plan.action, plan.occurrence, attempt?.outcome] : [verdict];
  }), [
    ['no-simulation'],
    ['needs-attention'],
    ['inconclusive'],
    ['verified', 'keyboardType', 1, 'detected'],
    ['needs-attention', 'keyboardPress', 1, 'missed'],
    ['verified', 'keyboardPress', 2, 'detected'],
    ['inconclusive', 'keyboardInsertText', 1, 'inconclusive'],
  ]);
  assert.equal(result.exitCode, 1);
  assert.doesNotMatch(JSON.stringify(result), /test input|Shift\+X|sample text/);
});

test('one test cannot catch another test’s simulation or a cleanup error', async (context) => {
  // Keep the project under the package so Playwright resolves the same local installation.
  const cwd = await mkdtemp(path.join(shop, '..', 'verification-'));
  context.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(path.join(cwd, 'cart.spec.js'), `
    import { test, expect } from '@playwright/test';
    let count = 0;
    test.beforeEach(async ({ page }) => {
      await page.setContent('<button onclick="this.textContent=1">0</button><h1>Cart</h1>');
    });
    test('A adds an item', async ({ page }) => {
      await page.locator('button').click();
      count = Number(await page.locator('button').innerText());
      expect(count).toBe(1);
    });
    test('B clicks an unrelated heading', async ({ page }) => {
      await page.locator('h1').click();
      expect(count).toBe(1);
    });
    test.describe('cleanup', () => {
      test.afterEach(async ({ page }) => {
        if (await page.locator('button').innerText() === '0') throw new Error('Cleanup failed.');
      });
      test('C checks only the heading', async ({ page }) => {
        await page.locator('button').click();
        await expect(page.locator('h1')).toHaveText('Cart');
      });
    });
  `);
  const output = `--output=${path.join(cwd, 'results')}`;
  const result = await verify({ cwd, args: [output, '--workers=1'] });
  assert.deepEqual(result.tests.map(({ verdict, simulations }) => [verdict, simulations[0]?.outcome]), [
    ['verified', 'detected'],
    ['needs-attention', 'missed'],
    ['inconclusive', 'inconclusive'],
  ]);
  assert.equal(result.exitCode, 1);

  const config = path.join(cwd, 'playwright.config.js');
  await writeFile(config, 'export default { metadata: { retest: { concurrency: 2 } } };');
  const parallel = await verify({ cwd, args: [output, '--workers=1'] });
  assert.deepEqual(parallel, result);

  await writeFile(config, 'export default { metadata: { retest: { concurrency: 0 } } };');
  const invalid = await verify({ cwd, args: [output, '--grep', 'adds an item'] });
  assert.equal(invalid.exitCode, 2);
  assert.match(invalid.error ?? '', /metadata\.retest\.concurrency/);

  await writeFile(config, "export default { globalTeardown: './teardown.js' };");
  await writeFile(path.join(cwd, 'teardown.js'), "export default async function teardown() { throw new Error('Global teardown failed.'); }");
  const stopped = await verify({ cwd, args: [output, '--grep', 'adds an item'] });
  assert.equal(stopped.exitCode, 2);
  assert.match(stopped.error ?? '', /Playwright did not finish cleanly/);
});

test('verify separates a login from the body and withholds uncertain results', async (context) => {
  const cwd = await mkdtemp(path.join(shop, '..', 'evidence-'));
  context.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(path.join(cwd, 'playwright.config.js'), `
    import shop from '../shop/playwright.config.js';
    export default { ...shop, testDir: '.', workers: 1, projects: [{ name: 'checks' }],
      webServer: { ...shop.webServer, command: 'node ../shop/shop.js' } };
  `);
  await writeFile(path.join(cwd, 'evidence.spec.js'), `
    import { test as plain, expect } from '@playwright/test';
    import { test } from '../shop/shop-test.js';
    import assert from 'node:assert/strict';

    plain.describe('with a login', () => {
      plain.beforeEach(async ({ page }) => {
        await page.goto('/login');
        await page.getByLabel('Username').fill('sam');
        await page.getByLabel('Password').fill(process.env.SHOP_PASSWORD);
        await page.getByRole('button').click();
        await expect(page.getByText('Signed in as sam.')).toBeVisible();
      });
      plain('A only checks in the hook', async ({ page }) => { await page.goto('/missing'); });
    });
    plain('B only checks absence after redirect', async ({ page }) => {
      await page.goto('/shop');
      await expect(page.getByTestId('cart-error')).toBeHidden();
    });
    plain('C sends a form to another host', async ({ page, baseURL }) => {
      await page.goto('/login');
      await page.locator('form').evaluate((form, url) => form.action = url, baseURL.replace('127.0.0.1', 'localhost') + '/login');
      await page.getByLabel('Username').fill('sam');
      await page.getByLabel('Password').fill(process.env.SHOP_PASSWORD);
      await page.getByRole('button').click();
      await expect(page.getByText('Signed in as sam.')).toBeVisible({ timeout: 1500 });
    });
    test('D forwards a real save', async ({ page }) => {
      await page.goto('/shop');
      await page.route('**/api/cart', async route => {
        if (route.request().method() !== 'POST') return route.continue();
        await route.fulfill({ response: await route.fetch() });
      });
      await page.getByRole('button', { name: 'Add Desk lamp to cart' }).click();
      await expect(page.getByTestId('count')).toHaveText('1');
      await page.reload();
      await expect(page.getByTestId('count')).toHaveText('1');
    });
    test('E verifies through Node', async ({ page }) => {
      await page.goto('/shop');
      await page.getByRole('button', { name: 'Add Desk lamp to cart' }).click();
      await page.getByText('Items: 1').waitFor({ timeout: 2000 });
      assert.equal(await page.getByTestId('total').innerText(), '$47');
    });
    test('F retries a failed request', async ({ page }) => {
      await page.goto('/shop');
      await page.evaluate(async () => {
        const add = () => fetch('/api/cart', { method: 'POST', body: 'desk' });
        if (!(await add()).ok) await add();
      });
      await page.reload();
      await expect(page.getByTestId('count')).toHaveText('1');
    });
  `);
  const result = await verify({ cwd, args: [`--output=${path.join(cwd, 'results')}`] });
  assert.deepEqual(seen(result), { exitCode: 1, tests: {
    'checks A': { verdict: 'needs-attention', reasons: ['missing-assertion'], simulations: [] },
    'checks B': { verdict: 'inconclusive', reasons: ['missing-assertion'], simulations: [] },
    'checks C': { verdict: 'verified', reasons: [], simulations: ['skipped-action detected'] },
    'checks D': { verdict: 'inconclusive', reasons: ['intercepted-response'], simulations: [] },
    'checks E': { verdict: 'inconclusive', reasons: [], simulations: ['failed-request inconclusive', 'skipped-action inconclusive'] },
    'checks F': { verdict: 'inconclusive', reasons: [], simulations: ['failed-request inconclusive'] },
  } });
  assert.doesNotMatch(JSON.stringify(result), /api[/]cart|internal:role/);
});

test('initial failure evidence separates setup, body, cleanup and ambiguous failures', async (context) => {
  const cwd = await mkdtemp(path.join(shop, '..', 'phases-'));
  context.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(path.join(cwd, 'phases.spec.js'), `
    import { test, expect } from '@playwright/test';
    const blocked = test.extend({ account: async ({}, use) => { throw new Error('private'); } });
    blocked('setup', async ({ account }) => {});
    test('body token=sample-marker', async () => { expect(1).toBe(2); });
    test.describe('cleanup', () => {
      test.afterEach(() => { throw new Error('private'); });
      test('after', () => { expect(true).toBe(true); });
      test('both', () => { throw new Error('private'); });
    });
    test.describe('soft', () => {
      test.beforeEach(() => { expect.soft(1).toBe(2); });
      test('continued', () => { expect(true).toBe(true); });
    });
    test.fail('unexpected pass', () => {});
    test.describe('skipped before cleanup', () => {
      test.beforeEach(() => test.skip());
      test.afterEach(() => { throw new Error('private'); });
      test('skipped', () => {});
    });
    const boxed = test.extend({ value: [async ({}, use) => { expect.soft(1).toBe(2); await use(1); }, { box: true }] });
    boxed('hidden setup steps', ({ value }) => {});
  `);
  const result = await verify({ cwd, args: ['--workers=1'] });
  assert.equal(result.exitCode, 1);
  assert.deepEqual(result.tests.map((item) => [item.failurePhase, item.testBodyExecuted]), [
    ['setup', false], ['body', true], ['teardown', true], ['unknown', true], ['setup', true], ['unknown', true],
    ['unknown', false], ['setup', null],
  ]);
  assert.doesNotMatch(JSON.stringify(result), /sample-marker|private/);
});

test('reruns use the exact id, retain serial prerequisites and honor suite retries', async (context) => {
  const cwd = await mkdtemp(path.join(shop, '..', 'reruns-'));
  context.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(path.join(cwd, 'reruns.spec.js'), `
    import { test, expect } from '@playwright/test';
    import { appendFileSync } from 'node:fs';
    let ready = false;
    test('sibling', () => { appendFileSync('runs', 's'); expect(true).toBe(true); });
    test('target › special', async ({ page }) => {
      appendFileSync('runs', 't');
      await page.setContent('<button onclick="this.textContent=1">0</button>');
      await page.click('button');
      expect(await page.innerText('button')).toBe('1');
    });
    test.describe.serial('ordered', () => {
      test('prepare', () => { ready = true; expect(ready).toBe(true); });
      test('use', async ({ page }) => {
        expect(ready).toBe(true);
        await page.setContent('<button onclick="this.textContent=1">0</button>');
        await page.click('button');
        expect(await page.innerText('button')).toBe('1');
      });
    });
    test.describe('retry', () => {
      test.describe.configure({ retries: 1 });
      test('last attempt', ({}, info) => { expect(info.retry).toBe(1); });
    });
  `);
  await writeFile(path.join(cwd, 'observer.cjs'), `
    module.exports = class { onEnd() { require('node:fs').appendFileSync('reported', 'r'); } };
  `);
  const result = await verify({ cwd, args: ['--workers=1', '--add-reporter', './observer.cjs'] });
  assert.equal(await readFile(path.join(cwd, 'reported'), 'utf8'), 'r');
  assert.deepEqual(result.tests.map((item) => item.verdict), ['no-simulation', 'verified', 'no-simulation', 'verified', 'no-simulation']);
  assert.equal(result.tests.at(-1)?.failurePhase, null);
  // Initial, isolated target comparison and simulation, then both full serial runs.
  assert.equal(await readFile(path.join(cwd, 'runs'), 'utf8'), 'stttstst');

  await writeFile(path.join(cwd, 'playwright.config.js'), 'export default { fullyParallel: true, shard: { current: 2, total: 2 } };');
  await writeFile(path.join(cwd, 'runs'), '');
  const shard = await verify({ cwd, args: ['--grep', 'sibling|special', '--add-reporter=./observer.cjs'] });
  assert.deepEqual(shard.tests.map((item) => item.verdict), ['verified']);
  assert.equal(await readFile(path.join(cwd, 'runs'), 'utf8'), 'ttt');
  assert.equal(await readFile(path.join(cwd, 'reported'), 'utf8'), 'rr');
});
