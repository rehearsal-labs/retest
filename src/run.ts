import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { exitOf, findPlaywright, startServer, type Server } from './playwright.ts';
import { buildRecords } from './record.ts';
import { startRelay, type Relay } from './relay.ts';
import type { Run, RunOptions } from './types.ts';

// Playwright loads the reporter by its path: `src/reporter.ts` from the source, `dist/reporter.js` once built.
const here = fileURLToPath(import.meta.url);
const reporter = path.join(path.dirname(here), `reporter${path.extname(here)}`);

/** Runs the project's Playwright tests once, with Retest between the tests and the browser. */
export async function runTests(options: RunOptions, session: { server?: Server; signal: AbortSignal }): Promise<Run & { dependents?: Map<string, string[]>; concurrency?: number }> {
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
    if (quiet) output = await mkdtemp(path.join(tmpdir(), 'retest-'));
    // The quiet runs report only to Retest and write to a folder of their own, so the first run's results stay.
    // Playwright's HTML reporter would otherwise serve its report after a failure and wait for Ctrl-C.
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PW_TEST_CONNECT_WS_ENDPOINT: relay.endpoint,
      RETEST_RELAY: relay.reporterEndpoint,
      PW_TEST_REPORTER: output ? undefined : reporter,
      PLAYWRIGHT_HTML_OPEN: 'never',
    };
    const args = ['test', ...options.args, '--retries=0'];
    // Playwright empties its output folder, so it gets one inside.
    if (output) args.push(`--reporter=${reporter}`, `--output=${path.join(output, 'results')}`);
    if (output && options.only) {
      // The first run already took its shard, so the files it ran are not split again.
      const list = path.join(output, 'retest-files.txt');
      await writeFile(list, options.only.join('\n'));
      args.push(`--test-list=${list}`, '--shard=1/1');
    }
    signal.throwIfAborted();
    const test = spawn(process.execPath, [playwright.cli, ...args], { cwd: options.cwd, env, stdio: quiet ? 'ignore' : 'inherit' });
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
    if (tests.length === 0) throw new Error('No tests were executed. Check your project and filters with npx playwright test --list.');
    const { finished } = relay.seen;
    // Mutation runs normally exit 1. Only an observed test failure can explain that exit.
    const failed = tests.some(({ status }) => status === 'failed' || status === 'timedOut');
    const expected = failed ? 1 : 0;
    if (!finished || finished.runnerError || finished.status !== (failed ? 'failed' : 'passed') || test.exitCode !== expected) {
      throw new Error('Playwright did not finish cleanly. Check Playwright setup, teardown and runner errors.');
    }
    const skipped = new Set(tests.filter((record) => record.setup && record.status === 'skipped').map((record) => record.test.project));
    for (const record of tests) if (record.status === 'passed') skipped.delete(record.test.project);
    if (relay.seen.tests.some((entry) => entry.status === 'passed' && entry.dependencies.some((name) => skipped.has(name)))) {
      throw new Error('A required setup project was skipped. Retest cannot verify the tests that depend on it.');
    }
    const dependents = new Map<string, string[]>();
    for (const entry of relay.seen.tests) {
      for (const dependency of entry.dependencies) {
        const files = dependents.get(dependency) ?? [];
        if (!files.includes(entry.listed)) files.push(entry.listed);
        dependents.set(dependency, files);
      }
    }
    if (finished.concurrency === null) throw new Error('Set metadata.retest.concurrency in your Playwright config to a positive whole number.');
    return { playwright: playwright.version, tests, dependents, concurrency: finished.concurrency };
  } finally {
    await relay?.close();
    if (output) await rm(output, { recursive: true, force: true });
  }
}
