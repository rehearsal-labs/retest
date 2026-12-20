import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { VerificationError, exitOf, findPlaywright, startServer, type Server } from './playwright.ts';
import { buildRecords } from './record.ts';
import { startRelay, type Relay } from './relay.ts';
import type { Run, RunOptions } from './types.ts';

// Playwright loads the reporter by its path: `src/reporter.ts` from the source, `dist/reporter.js` once built.
const here = fileURLToPath(import.meta.url);
const reporter = path.join(path.dirname(here), `reporter${path.extname(here)}`);

/** Runs the project's Playwright tests once, with Retest between the tests and the browser. */
export async function runTests(options: RunOptions & { target?: string }, session: { server?: Server; signal: AbortSignal }): Promise<Run & { sharded?: boolean; isolated?: Set<string>; dependents?: Map<string, string[]>; concurrency?: number }> {
  const playwright = findPlaywright(options.cwd);
  const simulations = options.simulations ?? new Map();
  const quiet = options.kind !== 'initial';
  const { signal } = session;
  signal.throwIfAborted();
  let relay: Relay | undefined;
  let output: string | undefined;
  try {
    // Only the launcher is shared. Each worker connection still launches a fresh browser.
    session.server ??= await startServer(playwright, options.cwd);
    relay = await startRelay(session.server.endpoint, simulations, options.cwd);
    output = await mkdtemp(path.join(tmpdir(), 'retest-'));
    // Keep automatic screenshots, videos, traces and error context private, even on the first run.
    // Playwright's HTML reporter would otherwise serve its report after a failure and wait for Ctrl-C.
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PW_TEST_CONNECT_WS_ENDPOINT: relay.endpoint,
      RETEST_RELAY: relay.reporterEndpoint,
      RETEST_TARGET: options.target,
      PW_TEST_REPORTER: quiet ? undefined : reporter,
      PLAYWRIGHT_HTML_OPEN: 'never',
    };
    const separator = options.args.indexOf('--');
    const args = ['test', ...(separator < 0 ? options.args : options.args.slice(0, separator))];
    // The default last-run file lives in outputDir. A fresh folder would silently select every test.
    if (args.includes('--last-failed')) throw new VerificationError('Choose the affected tests explicitly. Retest uses a fresh output folder for each run.');
    args.push('--retries=0', '--trace=off', '--output=' + path.join(output, 'results'));
    if (quiet) {
      // Playwright appends these even when --reporter overrides the configured reporters.
      for (let i = args.length - 1; i > 0; i--) {
        if (args[i] === '--add-reporter') args.splice(i, 2);
        else if (args[i]?.startsWith('--add-reporter=')) args.splice(i, 1);
      }
      args.push('--reporter=' + reporter);
    }
    if (quiet && options.only) {
      const list = path.join(output, 'retest-files.txt');
      await writeFile(list, options.only.join('\n'));
      args.push(`--test-list=${list}`);
    }
    if (separator >= 0) args.push(...options.args.slice(separator));
    signal.throwIfAborted();
    const test = spawn(process.execPath, [playwright.cli, ...args], { cwd: options.cwd, env, stdio: 'ignore' });
    const interrupt = () => test.kill('SIGINT');
    signal.addEventListener('abort', interrupt);
    try {
      await exitOf(test);
    } finally {
      signal.removeEventListener('abort', interrupt);
    }
    signal.throwIfAborted();
    await relay.settled();
    const tests = buildRecords(relay.seen, options.cwd, simulations);
    if (tests.length === 0) throw new VerificationError('No tests were executed. Check your project and filters with npx playwright test --list.');
    const { finished } = relay.seen;
    // Mutation runs normally exit 1. Only an observed test failure can explain that exit.
    const failed = tests.some(({ status }) => status === 'failed' || status === 'timedOut');
    const expected = failed ? 1 : 0;
    if (!finished || finished.runnerError || finished.status !== (failed ? 'failed' : 'passed') || test.exitCode !== expected) {
      throw new VerificationError('Playwright did not finish cleanly. Check Playwright setup, teardown and runner errors.');
    }
    const skipped = new Set(tests.filter((record) => record.setup && record.status === 'skipped').map((record) => record.test.project));
    for (const record of tests) if (record.status === 'passed') skipped.delete(record.test.project);
    if (relay.seen.tests.some((entry) => entry.status === 'passed' && entry.dependencies.some((name) => skipped.has(name)))) {
      throw new VerificationError('A required setup project was skipped. Retest cannot verify the tests that depend on it.');
    }
    const dependents = new Map<string, string[]>();
    for (const entry of relay.seen.tests) {
      for (const dependency of entry.dependencies) {
        const files = dependents.get(dependency) ?? [];
        if (!files.includes(entry.listed)) files.push(entry.listed);
        dependents.set(dependency, files);
      }
    }
    if (finished.concurrency === null) throw new VerificationError('Set metadata.retest.concurrency in your Playwright config to a positive whole number.');
    const isolated = new Set(relay.seen.tests.filter((test) => test.isolated && !test.setup).map((test) => test.id));
    return { playwright: playwright.version, tests, sharded: finished.sharded, isolated, dependents, concurrency: finished.concurrency };
  } finally {
    try {
      await relay?.close();
    } finally {
      if (output) await rm(output, { recursive: true, force: true });
    }
  }
}
