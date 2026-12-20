import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

/** Only messages written by Retest may reach the public result. */
export class VerificationError extends Error {}

/** The project's own `@playwright/test`. */
export interface Playwright {
  version: string;
  /** Its command line script, run with this Node. */
  cli: string;
}

/** Finds the `@playwright/test` that the project in `cwd` uses. */
export function findPlaywright(cwd: string): Playwright {
  let file: string;
  try {
    file = createRequire(path.join(cwd, 'package.json')).resolve('@playwright/test/package.json');
  } catch {
    throw new VerificationError('Retest could not find @playwright/test. Install it in the project first.');
  }
  const { version } = JSON.parse(readFileSync(file, 'utf8')) as { version: string };
  if (!/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(version)) throw new VerificationError('Check the installed Playwright version.');
  const [major = 0, minor = 0] = version.split('.').map(Number);
  if (major < 1 || (major === 1 && minor < 66)) throw new VerificationError('Retest needs @playwright/test 1.66.0 or newer.');
  return { version, cli: path.join(path.dirname(file), 'cli.js') };
}

/** Playwright's own browser server, from the project's install. */
export interface Server {
  endpoint: string;
  close(): Promise<void>;
}

// Puts the arguments from the environment into `process.argv` and runs Playwright's command line, so they stay out of `ps`.
const BOOTSTRAP = 'const args = JSON.parse(process.env.RETEST_SERVER_ARGS); delete process.env.RETEST_SERVER_ARGS; process.argv = [process.argv[0], ...args]; require(args[0]);';

/**
 * Starts `playwright run-server` on a free local port and a random path. It runs in its own process group, so a
 * Ctrl-C in the terminal does not stop it before the browsers it launched; closing its stdin stops it, and that also
 * happens when this process dies. `--unsafe` keeps the project's `launchOptions.args`, so anyone who knows the path
 * can make the server run a program: the path goes through the environment, which other users cannot read.
 */
export async function startServer(playwright: Playwright, cwd: string): Promise<Server> {
  const route = `/${randomBytes(16).toString('hex')}`;
  const args = [playwright.cli, 'run-server', '--host', '127.0.0.1', '--port', '0', '--path', route, '--unsafe'];
  const child = spawn(process.execPath, ['-e', BOOTSTRAP], {
    cwd,
    detached: true,
    env: { ...process.env, RETEST_SERVER_ARGS: JSON.stringify(args) },
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const exited = exitOf(child);
  const close = () => stop(child, exited, () => child.stdin?.end());
  let timer: NodeJS.Timeout | undefined;
  try {
    const endpoint = await new Promise<string>((resolve, reject) => {
      let text = '';
      const read = (chunk: Buffer) => {
        text += chunk.toString();
        const found = /Listening on (ws:\/\/\S+)/.exec(text)?.[1];
        if (!found) return;
        child.stdout?.off('data', read).resume();
        resolve(found);
      };
      child.stdout?.on('data', read);
      void exited.then(reject);
      timer = setTimeout(reject, 30_000);
    });
    return { endpoint, close };
  } catch {
    await close();
    throw new VerificationError("Playwright's browser server did not start. Check the installation and local server permissions.");
  } finally {
    clearTimeout(timer);
  }
}

/** Resolves once the process has ended, also when it could not start. */
export function exitOf(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    child.once('exit', () => resolve());
    child.once('error', () => resolve());
  });
}

/** Asks the process to end, then makes it end. Resolves when it is gone. */
async function stop(child: ChildProcess, exited: Promise<void>, ask: () => void): Promise<void> {
  const gone = (ms: number) => Promise.race([exited.then(() => true), new Promise<false>((resolve) => setTimeout(resolve, ms, false).unref())]);
  if (child.pid === undefined || (await gone(0))) return;
  ask();
  if (await gone(5000)) return;
  child.kill('SIGTERM');
  if (await gone(5000)) return;
  child.kill('SIGKILL');
  await exited;
}
