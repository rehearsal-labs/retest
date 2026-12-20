#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { stripVTControlCharacters } from 'node:util';
import { VerificationError, findPlaywright } from './playwright.ts';
import { render, renderHtml } from './report.ts';
import type { VerificationResult, TestResult } from './types.ts';
import { publicLabel, verify } from './verify.ts';

const usage = `Verify the effectiveness of your Playwright tests.

Usage
  npx retest init                          Set up Retest interactively
  npx retest verify [Playwright arguments] Verify your tests without prompts
  npx retest --help                        Show help
  npx retest --version                     Show the installed version

Examples
  npx retest verify tests/cart.spec.ts
  npx retest verify --project=chromium

Use a test environment where you can safely repeat sign-ins and writes.
`;

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
const print = (line: string) => process.stdout.write(`${line}\n`);
const warn = (line: string) => process.stderr.write(`${line}\n`);

function nextSteps(...steps: string[]): void {
  print('\nNext steps');
  for (const step of steps) print(`  ${step}`);
}

function quote(value: string): string {
  return /^[a-zA-Z0-9_./:=+-]+$/.test(value) ? value : "'" + value.replaceAll("'", "'\\''") + "'";
}

function rerun(target?: TestResult): string {
  const command = 'npx retest verify';
  if (!target) return command;
  const { file, project, line } = target.test;
  if (file === '[redacted]' || project === '[redacted]') return 'Choose the affected test with npx retest init.';
  // Playwright reads file filters as regular expressions. Keep test titles and raw user arguments out of shell commands.
  const filter = file.replaceAll('\\', '/').replace(/[+?^$(){}|[\]*]/g, '\\$&');
  const location = quote(`${file.startsWith('-') ? './' : ''}${filter}:${line}`);
  return `${command} ${location}${project ? ' ' + quote('--project=' + project) : ''}`;
}

function guidance(result: VerificationResult, args: string[], written: boolean, initial: boolean): void {
  const report = written ? 'Open retest-report/index.html.' : 'Check write access to retest-report/.';
  if (result.error !== undefined) {
    const retry = initial ? 'npx retest init' : args.length ? 'Retry npx retest verify with your Playwright arguments.' : rerun();
    nextSteps(retry, report);
    return;
  }
  const problem = ['failed', 'needs-attention', 'inconclusive'].map((verdict) =>
    result.tests.find((item) => item.verdict === verdict)).find((item) => item !== undefined);
  if (!problem) {
    const retry = args.length && result.tests.length > 1 ? 'Run the full suite with npx retest verify.' : rerun(args.length ? result.tests[0] : undefined);
    nextSteps(retry, report);
    return;
  }
  const finding = problem.findings[0];
  const source = finding?.location ?? problem.test;
  const location = stripVTControlCharacters(`${source.file}:${source.line}`).replace(/\p{C}/gu, ' ');
  let action = 'Review the expected result and the assertion';
  if (problem.verdict === 'failed') action = 'Inspect the Playwright failure';
  else if (finding?.code === 'intercepted-response') action = 'Check whether the test route forwarded the request';
  else if (finding?.code === 'application-unavailable') action = 'Check that the application stays available during verification';
  else if (problem.verdict === 'inconclusive' && finding?.code === 'missing-assertion') action = 'Confirm the expected page state with a Playwright assertion';
  else if (problem.verdict === 'inconclusive') action = 'Check application availability and the comparison run';
  else if (finding?.code === 'ignored-assertion-failure') action = 'Let the failed assertion fail the test';
  else if (finding?.code === 'missing-assertion') action = 'Add an assertion for the result of the action';
  else if (finding?.code === 'premature-assertion') action = 'Check the final state after the response arrives';
  nextSteps(`${action} at ${location}.`, rerun(problem), report);
}

async function run(args: string[], initial = false): Promise<number> {
  warn('Running Playwright tests…');
  const result = await verify({ args });
  if (result.error !== undefined) warn(result.error);
  else process.stdout.write(render(result, { color: process.stdout.isTTY === true && !process.env['NO_COLOR'] }));
  let written = false;
  try {
    directory('retest-report');
    const temporary = mkdtempSync('retest-report/.writing-');
    try {
      const file = path.join(temporary, 'index.html');
      writeFileSync(file, renderHtml(result));
      renameSync(file, 'retest-report/index.html');
      written = true;
    } finally {
      rmSync(temporary, { recursive: true });
    }
  } catch {
    warn('Could not write the HTML report.');
  }
  guidance(result, args, written, initial);
  return result.exitCode;
}

const cancelled = new Error('Setup stopped.');

async function approved(prompt: string): Promise<boolean> {
  const answer = await ask(`${prompt} [y/N] `);
  if (answer === 'cancel') throw cancelled;
  return /^(y|yes)$/.test(answer);
}

function ask(prompt: string): Promise<string> {
  return new Promise((resolve) => {
    const input = createInterface({ input: process.stdin, output: process.stdout });
    input.once('SIGINT', () => input.close());
    input.once('close', () => resolve('cancel'));
    input.question(prompt, (answer) => {
      resolve(answer.trim().toLowerCase());
      input.close();
    });
  });
}

async function choose<T>(items: T[], label: (item: T) => string, prompt: string): Promise<T[]> {
  items.forEach((item, index) => print(`  ${index + 1}. ${stripVTControlCharacters(publicLabel(label(item))).replace(/\p{C}/gu, ' ')}`));
  while (true) {
    const answer = await ask(prompt);
    if (answer === 'cancel') throw cancelled;
    if (!answer || answer === 'all') return items;
    const numbers = new Set(answer.split(/[,\s]+/).map(Number));
    const chosen = items.filter((_, index) => numbers.has(index + 1));
    if (chosen.length === numbers.size) return chosen;
    print('Enter numbers from the list, separated by commas.');
  }
}

interface Suite {
  title: string;
  suites?: Suite[];
  specs: { title: string; file: string; tests: { projectName: string }[] }[];
}

interface Listed {
  project: string;
  names: string[];
}

function collect(suite: Suite, parents: string[]): Listed[] {
  const tests = suite.specs.flatMap((spec) => spec.tests.map(({ projectName }) =>
    ({ project: projectName, names: [spec.file, ...parents, spec.title] })));
  return tests.concat((suite.suites ?? []).flatMap((child) => collect(child, child.title ? [...parents, child.title] : parents)));
}

function discover(): Listed[] {
  const playwright = findPlaywright(process.cwd());
  // Project metadata can be private. Read the list in memory and keep it out of logs and artifacts.
  const listed = spawnSync(process.execPath, [playwright.cli, 'test', '--list', '--reporter=json'], {
    encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, PLAYWRIGHT_JSON_OUTPUT_FILE: '', PLAYWRIGHT_JSON_OUTPUT_NAME: '' },
  });
  const failure = new Error('Could not list tests. Check your project with npx playwright test --list.');
  if (listed.status !== 0) throw failure;
  try {
    // A config or test module can print lines before Playwright writes its JSON.
    const json = listed.stdout.slice(listed.stdout.lastIndexOf('\n{') + 1);
    const { suites } = JSON.parse(json) as { suites: Suite[] };
    return suites.flatMap((suite) => collect(suite, []));
  } catch {
    throw failure;
  }
}

function describe({ project, names }: Listed): string {
  return [`[${project}]`, ...names].join(' › ');
}

function selection(folder: string, tests: Listed[], chosen: Listed[]): string[] {
  if (chosen.length === tests.length) return [];
  // Keep unselected siblings excluded on every run.
  const included = new Set(chosen);
  const skipped = tests.filter((test) => !included.has(test));
  const lines = tests.map(describe);
  if (new Set(lines).size !== lines.length ||
    tests.some(({ project, names }) => [project, ...names].some((part) => /[\r\n›]/.test(part) || part.trim() !== part))) {
    throw new VerificationError('Playwright cannot distinguish these test names in a test list. Use retest verify with a Playwright filter.');
  }
  const keep = path.join(folder, 'selected.txt');
  const omit = path.join(folder, 'excluded.txt');
  writeFileSync(keep, chosen.map(describe).join('\n'));
  writeFileSync(omit, skipped.map(describe).join('\n'));
  return [`--test-list=${keep}`, `--test-list-invert=${omit}`];
}

async function interactive(): Promise<number> {
  const folder = mkdtempSync(path.join(tmpdir(), 'retest-select-'));
  try {
    const tests = discover();
    if (!tests.length) throw new VerificationError('Playwright found no tests in this project. Check your configuration with npx playwright test --list.');
    const projects = [...new Set(tests.map((test) => test.project))];
    print(`Retest · ${tests.length} ${tests.length === 1 ? 'test' : 'tests'} found`);
    const selected = projects.length === 1 ? projects :
      await choose(projects, (name) => name || 'Default project', 'Select Playwright projects by number, separated by commas [all] ');
    const available = tests.filter((test) => selected.includes(test.project));
    const chosen = await choose(available, describe, 'Select tests to verify by number, separated by commas [all] ');
    const args = selection(folder, tests, chosen);
    await setup();
    print('Retest repeats real actions, including sign-ins, writes and Playwright setup. Use data you can reset.');
    if (!await approved(`Is it safe to repeat ${chosen.length === 1 ? 'this test' : `these ${chosen.length} tests`}?`)) {
      print('Verification cancelled. No tests were run. Any setup changes remain in place.');
      nextSteps('Use a test environment with data you can reset.', 'When it is safe, choose tests again with npx retest init.');
      return 0;
    }
    return await run(args, true);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

function directory(folder: string): void {
  if (!lstatSync(folder, { throwIfNoEntry: false })) mkdirSync(folder);
  if (!lstatSync(folder).isDirectory()) throw new VerificationError('Expected a project directory. Check the project folders and write permissions.');
}

const locks = {
  npm: ['package-lock.json', 'npm-shrinkwrap.json'],
  pnpm: ['pnpm-lock.yaml'],
  yarn: ['yarn.lock'],
  bun: ['bun.lock', 'bun.lockb'],
};
type Manager = keyof typeof locks;

function packageManager(declared?: string): Manager | undefined {
  const managers = Object.keys(locks) as Manager[];
  if (declared) return managers.find((name) => name === declared.split('@')[0]);
  const matches = managers.filter((manager) => locks[manager].some((file) => existsSync(file)));
  return matches.length === 0 ? 'npm' : matches.length === 1 ? matches[0] : undefined;
}

function workflow(manager: Manager, installed: boolean): string {
  const locked = locks[manager].some((file) => existsSync(file));
  const install = {
    npm: locked ? 'npm ci' : 'npm install',
    pnpm: 'pnpm install',
    yarn: 'yarn install',
    bun: 'bun install',
  };
  const prepare = {
    npm: '',
    pnpm: '      - run: corepack enable\n',
    yarn: '      - run: corepack enable\n',
    bun: '      - uses: oven-sh/setup-bun@v2\n',
  };
  const local = { npm: 'npx', pnpm: 'pnpm exec', yarn: 'yarn', bun: 'bunx' }[manager];
  const retest = installed ? `${local} retest` : `npx --yes retest@${version}`;
  return `name: Retest
on: pull_request
permissions:
  contents: read

jobs:
  verify:
    runs-on: ubuntu-latest
    timeout-minutes: 60
    steps:
      - uses: actions/checkout@v6
        with:
          persist-credentials: false
      - uses: actions/setup-node@v6
        with:
          node-version: 24
${prepare[manager]}      - run: ${install[manager]}
      - run: ${local} playwright install --with-deps
      - run: ${retest} verify
      - uses: actions/upload-artifact@v7
        if: always()
        with:
          name: retest-report
          path: retest-report/index.html
`;
}

function hasWorkflow(): boolean {
  const folder = '.github/workflows';
  if (!existsSync(folder)) return false;
  return readdirSync(folder, { withFileTypes: true }).some((file) =>
    /^retest\.ya?ml$/i.test(file.name) || (file.isFile() && /\.ya?ml$/i.test(file.name) &&
      /\bretest(?:@\S+)?\s+verify\b/.test(readFileSync(path.join(folder, file.name), 'utf8'))));
}

function agentTargets(): string[] {
  const detected = [
    { name: 'Codex', command: 'codex', markers: ['.codex', 'AGENTS.md'] },
    { name: 'Claude Code', command: 'claude', markers: ['.claude', 'CLAUDE.md'] },
    { name: 'Cursor', command: 'cursor', markers: ['.cursor', '.cursorrules'] },
    { name: 'GitHub Copilot', command: 'copilot', markers: ['.github/copilot-instructions.md', '.github/skills'] },
  ].filter(({ markers, command }) => markers.some((file) => existsSync(file)) ||
    process.env['PATH']?.split(path.delimiter).some((folder) => existsSync(path.join(folder, command))));
  const targets = new Set<string>();
  const has = (root: string) => existsSync(`${root}/skills/retest`);
  for (const { command } of detected) {
    if (command === 'copilot' && (detected.some((agent) => agent.command === 'claude') || has('.github') || has('.claude') || has('.agents'))) continue;
    if (command === 'cursor' && has('.cursor')) continue;
    const root = command === 'claude' ? '.claude' : '.agents';
    if (!has(root)) targets.add(root);
  }
  if (!detected.length && !['.agents', '.claude', '.github', '.cursor'].some(has)) targets.add('.agents');
  if (targets.size && detected.length) print(`Detected ${detected.map(({ name }) => name).join(', ')}.`);
  return [...targets];
}

async function setup(): Promise<void> {
  const manifest = existsSync('package.json') ? JSON.parse(readFileSync('package.json', 'utf8')) as {
    packageManager?: string;
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  } : undefined;
  const manager = manifest && packageManager(manifest.packageManager);
  let installed = Boolean(manifest?.dependencies?.['retest'] || manifest?.devDependencies?.['retest']);
  if (!manager) warn('Could not identify one package manager. Skipping installation and workflow setup.');
  if (manager && !installed) {
    const args = [manager === 'npm' ? 'install' : 'add', manager === 'bun' ? '-d' : '-D', `retest@${version}`];
    if (await approved(`Add Retest as a development dependency (${manager} ${args.join(' ')})?`)) {
      installed = spawnSync(manager, args, { stdio: 'inherit', shell: process.platform === 'win32' }).status === 0;
      if (!installed) throw new VerificationError(`Installation failed. Check ${manager} and your project dependencies.`);
    }
  }
  const roots = agentTargets();
  if (roots.length) {
    print(`Project skill folders · ${roots.map((root) => root + '/skills/retest').join(', ')}`);
    if (await approved('Install the Retest skill for your coding agents?')) {
      for (const root of roots) {
        directory(root);
        directory(`${root}/skills`);
        const skill = `${root}/skills/retest`;
        mkdirSync(skill);
        cpSync(new URL('../skill/', import.meta.url), skill, { recursive: true, force: false, errorOnExist: true });
        print(`Added ${skill}/SKILL.md.`);
      }
    }
  }
  if (manager && !hasWorkflow() && await approved('Add a GitHub Actions workflow to verify all tests on pull requests and upload the HTML report?')) {
    directory('.github');
    directory('.github/workflows');
    writeFileSync('.github/workflows/retest.yml', workflow(manager, installed), { flag: 'wx' });
    print('Added .github/workflows/retest.yml.');
  }
}

async function main([command, ...rest]: string[]): Promise<number> {
  if (command === 'verify') return run(rest);
  if (command === '--version') {
    print(version);
    return 0;
  }
  if (command === undefined || command === '--help') {
    process.stdout.write(usage);
    return 0;
  }
  if (command !== 'init') {
    warn('Unknown command.\n\n' + usage);
    return 2;
  }
  if (rest.length || !process.stdin.isTTY || !process.stdout.isTTY || process.env['CI']) {
    warn('Run init in an interactive terminal without arguments.');
    nextSteps('Use npx retest verify for CI, agents and Playwright arguments.', 'For setup, run npx retest init in your terminal.');
    return 2;
  }
  try {
    return await interactive();
  } catch (error) {
    if (error === cancelled) {
      print('Verification cancelled. No tests were run. Any setup changes remain in place.');
      nextSteps('When it is safe to repeat the tests, run npx retest init.');
      return 0;
    }
    const message = error instanceof VerificationError ? error.message : 'Could not start Retest.';
    warn(message);
    nextSteps('npx retest init');
    return 2;
  }
}

process.exitCode = await main(process.argv.slice(2));
