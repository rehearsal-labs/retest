import { styleText } from 'node:util';
import type { Result, TestResult, Verdict } from './types.ts';

const labels: Record<Verdict, string> = {
  'real-pass': 'Real pass',
  passed: 'Passed',
  'proves-nothing': 'Proves nothing',
  incomplete: 'Incomplete',
  failed: 'Failed',
};

const colors: Record<Verdict, 'green' | 'red' | 'yellow'> = {
  'real-pass': 'green',
  passed: 'green',
  'proves-nothing': 'red',
  incomplete: 'yellow',
  failed: 'red',
};

/** The words of a verdict in the summary line, after a count of more than one. */
const plurals: Record<Verdict, string> = {
  'real-pass': 'real passes',
  passed: 'passed',
  'proves-nothing': 'prove nothing',
  incomplete: 'incomplete',
  failed: 'failed',
};

const width = Math.max(...Object.values(labels).map((label) => label.length)) + 2;

/** The result as text for a terminal: one line per test, what was found under it, and a summary line. */
export function render(result: Result, options: { color: boolean }): string {
  const lines: string[] = [];
  for (const { test, verdict, findings, breaks } of result.tests.toSorted(byPlace)) {
    const label = labels[verdict];
    const shown = options.color ? styleText(colors[verdict], label, { validateStream: false }) : label;
    const project = test.project ? ` (${test.project})` : '';
    lines.push(`${shown}${' '.repeat(width - label.length)}${test.file}:${test.line}  ${test.title.join(' › ')}${project}`);
    if (verdict === 'real-pass' || verdict === 'passed') continue;
    for (const words of new Set([...findings, ...breaks].map((found) => found.words))) lines.push(' '.repeat(width) + words);
  }
  const counts = (Object.keys(labels) as Verdict[]).flatMap((verdict) => {
    const count = result.tests.filter((test) => test.verdict === verdict).length;
    if (count === 0) return [];
    return [`${count} ${count === 1 ? labels[verdict].toLowerCase() : plurals[verdict]}`];
  });
  const total = `${result.tests.length} ${result.tests.length === 1 ? 'test' : 'tests'}`;
  lines.push('', counts.length > 0 ? `${total}: ${counts.join(', ')}.` : `${total}.`);
  return `${lines.join('\n')}\n`;
}

function byPlace(a: TestResult, b: TestResult): number {
  return a.test.file.localeCompare(b.test.file) || a.test.line - b.test.line || a.test.project.localeCompare(b.test.project);
}
