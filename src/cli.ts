#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { render } from './report.ts';
import { verify } from './verify.ts';

const usage = `Usage:
  retest verify [arguments for playwright test]
  retest --version
  retest --help

retest verify runs your Playwright tests, judges every pass, then breaks the app from outside and runs the tests again.
`;

async function main([command, ...rest]: string[]): Promise<number> {
  if (command === 'verify') {
    const result = await verify({ args: rest });
    if (result.error !== undefined) {
      process.stderr.write(`${result.error}\n`);
      return 2;
    }
    process.stdout.write(render(result, { color: process.stdout.isTTY === true && !process.env['NO_COLOR'] }));
    return result.exitCode;
  }
  if (command === '--version') {
    // package.json sits one folder above both src/ and dist/.
    const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
    process.stdout.write(`${version}\n`);
    return 0;
  }
  if (command === undefined || command === '--help') {
    process.stdout.write(usage);
    return 0;
  }
  process.stderr.write(`Unknown command "${command}".\n\n${usage}`);
  return 2;
}

process.exitCode = await main(process.argv.slice(2));
