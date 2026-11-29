// The call log Playwright attaches to an error, as plain lines. Reads only the error's facts, so the report can use it
// without Playwright installed.

import type { ErrorFacts } from './types.ts'

/** A call-log line without its compression marks: "  - performing click action" and "  3 × retrying" become plain. */
export function plainLine(line: string): string {
  return line
    .trim()
    .replace(/^\d+ × /, '')
    .replace(/^- /, '')
    .trim()
}

/** The call log as plain lines, from `log` or, when that is missing, from the message's "Call log:" section. */
export function callLog(facts: ErrorFacts): string[] {
  if (facts.log) return facts.log.map(plainLine).filter((line) => line.length > 0)
  const at = facts.message.indexOf('\nCall log:\n')
  if (at < 0) return []
  return facts.message
    .slice(at + '\nCall log:\n'.length)
    .replace(/\u001b\[[0-9;]*m/g, '')
    .split('\n')
    .map(plainLine)
    .filter((line) => line.length > 0)
}
