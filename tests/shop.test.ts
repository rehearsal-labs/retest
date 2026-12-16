import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import type { Reason, Result, Verdict } from '../src/types.ts';
import { verify } from '../src/verify.ts';

const shop = fileURLToPath(new URL('fixtures/shop/', import.meta.url));
const projects = ['chromium', 'firefox', 'webkit'];

interface Seen {
  verdict: Verdict;
  reasons: Reason[];
  /** Each break's kind and outcome. */
  breaks: string[];
}

const eight: Record<string, Seen> = {
  A: { verdict: 'proves-nothing', reasons: ['no-check'], breaks: [] },
  B: {
    verdict: 'proves-nothing',
    reasons: ['survived-failed-save', 'survived-skipped-action'],
    breaks: ['failed-save survived', 'skipped-action survived'],
  },
  C: { verdict: 'proves-nothing', reasons: ['failed-check-ignored'], breaks: [] },
  D: { verdict: 'proves-nothing', reasons: ['survived-skipped-action'], breaks: ['skipped-action survived'] },
  F: { verdict: 'proves-nothing', reasons: ['checked-too-early'], breaks: [] },
  G: {
    verdict: 'proves-nothing',
    reasons: ['survived-failed-save', 'survived-skipped-action'],
    breaks: ['failed-save survived', 'skipped-action survived'],
  },
  H: { verdict: 'real-pass', reasons: [], breaks: ['failed-save caught', 'skipped-action caught'] },
  I: { verdict: 'real-pass', reasons: [], breaks: ['failed-save caught', 'skipped-action caught'] },
};
// The sign-in is broken too, and the test that needs it still gets its own breaks.
const sharedLogin: Record<string, Seen> = {
  'sign-in J': { verdict: 'real-pass', reasons: [], breaks: ['failed-save caught', 'skipped-action caught'] },
  'signed-in K': { verdict: 'real-pass', reasons: [], breaks: ['failed-save caught', 'skipped-action caught'] },
  'signed-in L': { verdict: 'passed', reasons: [], breaks: [] },
};
const killed: Seen = { verdict: 'incomplete', reasons: ['app-stopped'], breaks: [] };

/** The result by project and the test's letter, so it compares whole against what each test should get. */
function seen(result: Result): { error?: string; exitCode: number; tests: Record<string, Seen> } {
  const tests: Record<string, Seen> = {};
  for (const { test: key, verdict, findings, breaks } of result.tests) {
    tests[`${key.project} ${key.title.at(-1)?.[0] ?? ''}`] = {
      verdict,
      reasons: findings.map(({ reason }) => reason),
      breaks: breaks.map(({ break: plan, outcome }) => `${plan.kind} ${outcome}`),
    };
  }
  return { ...(result.error !== undefined && { error: result.error }), exitCode: result.exitCode, tests };
}

test('verify gives each shop test its verdict in three browsers', async () => {
  const expected: Record<string, Seen> = { ...sharedLogin };
  for (const project of projects) for (const [letter, verdict] of Object.entries(eight)) expected[`${project} ${letter}`] = verdict;
  assert.deepEqual(seen(await verify({ cwd: shop, args: ['--grep-invert', 'shop killed'] })), { exitCode: 1, tests: expected });

  // E stops the shop, and the shop's port is fixed: one call per project, one after the other.
  for (const project of projects) {
    const result = await verify({ cwd: shop, args: [`--project=${project}`, '--grep', 'shop killed'] });
    assert.deepEqual(seen(result), { exitCode: 2, tests: { [`${project} E`]: killed } });
  }
});
