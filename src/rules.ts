import { inBody } from './breaks.ts';
import type { Finding, Place, Reason, TestRecord } from './types.ts';

/** What one run of a test that passed shows by itself, before anything is broken: the finding of every rule that applies, in the rules' order. */
export function judge(record: TestRecord): Finding[] {
  const findings: Finding[] = [];
  const passed = record.pageChecks.filter((check) => check.passed);
  const checks = [...record.pageChecks, ...record.valueChecks];

  const failed = checks.filter((check) => !check.passed).toSorted((first, second) => first.at - second.at)[0];
  if (failed) {
    findings.push(finding('failed-check-ignored', failed.place, `${theCheck(failed.place)} failed and the test still passed.`));
  }

  // A project others depend on prepares them, such as a sign-in. It may check nothing: the tests that need it would fail.
  const action = record.actions.find((item) => inBody(record, item));
  if (checks.length === 0 && !record.setup) {
    const count = record.reads.length;
    const reads = count === 0 ? '' : ` It read the page ${count === 1 ? 'once' : `${count} times`} and decided nothing with a check.`;
    findings.push(finding('no-check', undefined, `This test checks nothing.${reads}`));
  } else if (action && checks.every((check) => check.ended < action.at) && !record.setup) {
    findings.push(finding('no-check', action.place, `This test checks nothing after the ${action.kind}${action.place ? ` at line ${action.place.line}` : ''}.`));
  }

  const last = passed.toSorted((first, second) => first.ended - second.ended).at(-1);
  if (last?.early?.holdsAfter === false) {
    findings.push(finding('checked-too-early', last.place, `${theCheck(last.place)} passed before the app answered ${last.early.save}. After the answer the check no longer holds.`));
  }

  const faked = record.requests.find((request) => request.own && request.save && request.answeredBy === 'test');
  if (faked) {
    findings.push(finding('faked-answer', undefined, `The test answered ${faked.method} ${pathOf(faked.url)} itself, so the app never handled the save.`));
  }

  return findings;
}

// A person reads the path. The record keeps the origin.
function pathOf(url: string): string {
  return URL.canParse(url) ? new URL(url).pathname : url;
}

function finding(reason: Reason, place: Place | undefined, words: string): Finding {
  return place ? { reason, place, words } : { reason, words };
}

function theCheck(place: Place | undefined): string {
  return place ? `The check at line ${place.line}` : 'A check';
}
