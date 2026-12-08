import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';

const execute = promisify(execFile);

const LOCK_PATH = '/tmp/retest-heavy-gate.lock';
const LOCK_RETRY_MS = 15_000;
const LOCK_MAX_ATTEMPTS = 20;
const LOCKF_BUSY_EXIT = 75;

type Options = {
  readonly paths: readonly string[];
  readonly dryRun: boolean;
  readonly skipDocs: boolean;
  readonly skipLint: boolean;
  readonly skipTypecheck: boolean;
  readonly skipUnit: boolean;
  readonly skipTypes: boolean;
  readonly runIntegration: boolean;
};

type RunResult = {
  readonly code: number;
};

function parseArguments(argv: readonly string[]): Options {
  let dryRun = false;
  let skipDocs = false;
  let skipLint = false;
  let skipTypecheck = false;
  let skipUnit = false;
  let skipTypes = false;
  let runIntegration = false;
  const paths: string[] = [];

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? '';
    if (arg === '--') {
      paths.push(...argv.slice(index + 1));
      break;
    }
    if (arg === '--dry-run') dryRun = true;
    else if (arg === '--no-docs') skipDocs = true;
    else if (arg === '--no-lint') skipLint = true;
    else if (arg === '--no-typecheck') skipTypecheck = true;
    else if (arg === '--no-unit') skipUnit = true;
    else if (arg === '--no-types') skipTypes = true;
    else if (arg === '--lint') skipLint = false;
    else if (arg === '--integration') runIntegration = true;
    else if (arg === '--help' || arg === '-h') {
      process.stdout.write([
        'Usage: npm run check:changed -- [options] [paths...]',
        '',
        'Runs local checks for Retest: agent docs, Oxlint, typecheck (TS 6 + TS 7 under lock),',
        'unit tests, type tests, and any changed integration test files.',
        '',
        'Options:',
        '  --integration     Run full integration suite (under lock)',
        '  --no-docs         Skip AGENTS.md budget and link check',
        '  --no-lint         Skip Oxlint (npm run lint)',
        '  --no-typecheck    Skip npm run typecheck',
        '  --no-unit         Skip npm run test:unit',
        '  --no-types        Skip npm run test:types',
        '  --dry-run         Print planned commands without running them',
        '',
      ].join('\n'));
      process.exit(0);
    }
    else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`);
    }
    else {
      paths.push(arg);
    }
  }

  return { paths, dryRun, skipDocs, skipLint, skipTypecheck, skipUnit, skipTypes, runIntegration };
}

async function git(args: readonly string[]): Promise<string | null> {
  try {
    const { stdout } = await execute('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    return stdout;
  }
  catch {
    return null;
  }
}

async function listWorkingTreePaths(root: string): Promise<string[]> {
  const output = await git(['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  if (output === null) return [];
  const entries = output.split('\0').filter(item => item.length > 0);
  const paths: string[] = [];
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index] ?? '';
    const status = entry.slice(0, 2);
    const file = entry.slice(3);
    if (file.length > 0) paths.push(relative(root, resolve(root, file)).replace(/\\/g, '/'));
    if (status.includes('R') || status.includes('C')) index += 1;
  }
  return [...new Set(paths)].toSorted();
}

async function hasCommand(binary: string): Promise<boolean> {
  try {
    await execute('which', [binary]);
    return true;
  }
  catch {
    return false;
  }
}

function spawnStream(command: string, args: readonly string[]): Promise<RunResult> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { stdio: 'inherit' });
    child.on('error', reject);
    child.on('close', code => resolvePromise({ code: code ?? 1 }));
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolvePromise => setTimeout(resolvePromise, ms));
}

async function runStep(
  label: string,
  command: string,
  args: readonly string[],
  useLock: boolean,
  dryRun: boolean,
): Promise<number> {
  const finalCommand = useLock ? 'lockf' : command;
  const finalArgs = useLock ? ['-t', '0', LOCK_PATH, command, ...args] : [...args];
  process.stdout.write(`\n==> ${label}\n$ ${finalCommand} ${finalArgs.join(' ')}\n`);
  if (dryRun) return 0;

  for (let attempt = 1; attempt <= LOCK_MAX_ATTEMPTS; attempt += 1) {
    const result = await spawnStream(finalCommand, finalArgs);
    if (!useLock || result.code !== LOCKF_BUSY_EXIT) return result.code;
    process.stderr.write(`Heavy gate lock busy (${attempt}/${LOCK_MAX_ATTEMPTS}); retrying in 15s...\n`);
    await sleep(LOCK_RETRY_MS);
  }
  throw new Error(`Timed out waiting for heavy gate lock at ${LOCK_PATH}.`);
}

async function main(): Promise<void> {
  const root = process.cwd();
  const options = parseArguments(process.argv.slice(2));
  const useLock = await hasCommand('lockf');
  const changedPaths = options.paths.length > 0
    ? [...new Set(options.paths.map(item => relative(root, resolve(root, item)).replace(/\\/g, '/')))].toSorted()
    : await listWorkingTreePaths(root);

  process.stdout.write(`Changed paths (${changedPaths.length}): ${changedPaths.slice(0, 8).join(', ')}`);
  if (changedPaths.length > 8) process.stdout.write(` ... (+${changedPaths.length - 8} more)`);
  process.stdout.write('\n');

  if (!options.skipDocs) {
    const code = await runStep('Agent docs check', 'node', ['scripts/ci/check-agent-docs.ts'], false, options.dryRun);
    if (code !== 0) {
      process.exitCode = code;
      return;
    }
  }

  const docsOnly = changedPaths.length > 0 && changedPaths.every(item => (
    item.endsWith('.md') || item === 'LICENSE' || item === 'NOTICE' || item.startsWith('docs/') || item.startsWith('skill/')
  ));
  if (docsOnly && !options.runIntegration) {
    process.stdout.write('\nOnly documentation changed; skipping code gates.\n');
    return;
  }

  if (!options.skipLint) {
    const code = await runStep('Oxlint', 'npm', ['run', 'lint'], false, options.dryRun);
    if (code !== 0) {
      process.exitCode = code;
      return;
    }
  }

  if (!options.skipTypecheck) {
    const code = await runStep('Typecheck (TS 6 + TS 7)', 'npm', ['run', 'typecheck'], useLock, options.dryRun);
    if (code !== 0) {
      process.exitCode = code;
      return;
    }
  }

  if (!options.skipUnit) {
    const code = await runStep('Unit tests', 'npm', ['run', 'test:unit'], false, options.dryRun);
    if (code !== 0) {
      process.exitCode = code;
      return;
    }
  }

  if (!options.skipTypes) {
    const code = await runStep('Type tests', 'npm', ['run', 'test:types'], false, options.dryRun);
    if (code !== 0) {
      process.exitCode = code;
      return;
    }
  }

  if (options.runIntegration) {
    const code = await runStep('Integration tests (full)', 'npm', ['run', 'test:integration'], useLock, options.dryRun);
    if (code !== 0) {
      process.exitCode = code;
      return;
    }
  }
  else {
    const changedIntegration = changedPaths.filter(item => (
      item.startsWith('tests/integration/') && item.endsWith('.test.ts') && existsSync(join(root, item))
    ));
    if (changedIntegration.length > 0) {
      const code = await runStep(
        `Changed integration tests (${changedIntegration.length})`,
        'node',
        ['--conditions=retest-source', '--test', '--test-concurrency=1', ...changedIntegration],
        useLock,
        options.dryRun,
      );
      if (code !== 0) {
        process.exitCode = code;
        return;
      }
    }
    else {
      process.stdout.write('\n==> Integration tests: skipped (none changed; pass --integration for full suite).\n');
    }
  }

  process.stdout.write('\nAll planned checks passed.\n');
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : 'check:changed failed.'}\n`);
  process.exitCode = 1;
});
