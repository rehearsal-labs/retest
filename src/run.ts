import { spawn, type ChildProcess } from 'node:child_process';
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
const STOPPED = 'The run was stopped with Ctrl-C.';

/** Runs the project's Playwright tests once, with Retest between the tests and the browser. */
export async function runTests(options: RunOptions): Promise<Run> {
  const playwright = findPlaywright(options.cwd);
  const breaks = options.breaks ?? new Map();
  const quiet = options.kind !== 'first';
  let interrupted = false;
  let test: ChildProcess | undefined;
  // Playwright gets a Ctrl-C in the terminal itself and stops its tests. One sent to this process alone is passed on.
  const onInterrupt = () => {
    interrupted = true;
    test?.kill('SIGINT');
  };
  process.on('SIGINT', onInterrupt);
  let server: Server | undefined;
  let relay: Relay | undefined;
  let output: string | undefined;
  try {
    server = await startServer(playwright, options.cwd);
    relay = await startRelay(server.endpoint, breaks);
    if (quiet) output = await mkdtemp(path.join(tmpdir(), 'retest-'));
    if (interrupted) throw new Error(STOPPED);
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
    test = spawn(process.execPath, [playwright.cli, ...args], { cwd: options.cwd, env, stdio: quiet ? 'ignore' : 'inherit' });
    await exitOf(test);
    if (interrupted) throw new Error(STOPPED);
    await relay.settled();
    const tests = buildRecords(relay.seen, options.cwd, breaks);
    if (tests.length === 0) throw new Error('Playwright ended without starting any test.');
    return { playwright: playwright.version, tests };
  } finally {
    process.off('SIGINT', onInterrupt);
    await relay?.close();
    await server?.close();
    if (output) await rm(output, { recursive: true, force: true });
  }
}
