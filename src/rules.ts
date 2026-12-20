import { inBody, publicMethod } from './breaks.ts';
import type { Finding, SourceLocation, FindingCode, TestRecord } from './types.ts';

/** What one run of a test that passed shows by itself, before anything is broken: the finding of every rule that applies, in the rules' order. */
export function judge(record: TestRecord): Finding[] {
  const findings: Finding[] = [];
  const checks = [...record.pageChecks, ...record.valueChecks].filter((check) => inBody(record, check));
  const passed = record.pageChecks.filter((check) => check.passed && inBody(record, check));

  const failed = checks.filter((check) => !check.passed).toSorted((first, second) => first.at - second.at)[0];
  if (failed) {
    findings.push(finding('ignored-assertion-failure', failed.location, `${theCheck(failed.location)} failed, but the test passed.`));
  }

  // A project others depend on prepares them, such as a sign-in. It may check nothing: the tests that need it would fail.
  const action = record.actions.find((item) => inBody(record, item));
  if (checks.length === 0 && !record.setup) {
    const count = record.reads.filter((read) => inBody(record, read)).length;
    const reads = count === 0 ? '' : ` It read the page ${count === 1 ? 'once' : `${count} times`}.`;
    findings.push(finding('missing-assertion', undefined, `Retest detected no Playwright checks in the test body.${reads}`));
  } else if (action && checks.every((check) => check.ended < action.at) && !record.setup) {
    findings.push(finding('missing-assertion', action.location, `Retest detected no Playwright checks after the ${action.kind}${action.location ? ` on line ${action.location.line}` : ''}.`));
  }

  const last = passed.toSorted((first, second) => first.ended - second.ended).at(-1);
  if (last?.early?.holdsAfter === false) {
    findings.push(finding('premature-assertion', last.location, `${theCheck(last.location)} passed before the ${publicMethod(last.early.save)} response arrived and failed when Retest checked again.`));
  }

  const faked = record.requests.find((request) => inBody(record, request) && request.own && request.save && request.answeredBy === 'test');
  if (faked) {
    findings.push(finding('intercepted-response', undefined, `A test route supplied the ${publicMethod(faked.method)} response. Retest cannot confirm whether the application handled the request.`));
  }

  return findings;
}

function finding(code: FindingCode, location: SourceLocation | undefined, message: string): Finding {
  return location ? { code, location, message } : { code, message };
}

function theCheck(location: SourceLocation | undefined): string {
  return location ? `The assertion on line ${location.line}` : 'An assertion';
}
