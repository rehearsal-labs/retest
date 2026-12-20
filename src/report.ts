import { styleText } from 'node:util';
import type { FindingCode, SimulationOutcome, TestResult, Verdict, VerificationResult } from './types.ts';

const labels: Record<Verdict, string> = {
  verified: 'Verified',
  'no-simulation': 'No simulation',
  'needs-attention': 'Needs attention',
  inconclusive: 'Inconclusive',
  failed: 'Test failed',
};

const colors: Record<Verdict, 'green' | 'red' | 'yellow' | 'gray'> = {
  verified: 'green',
  'no-simulation': 'gray',
  'needs-attention': 'red',
  inconclusive: 'yellow',
  failed: 'red',
};

const findingsByCode: Record<FindingCode, string> = {
  'missing-assertion': 'Missing assertion',
  'ignored-assertion-failure': 'Ignored assertion failure',
  'premature-assertion': 'Premature assertion',
  'intercepted-response': 'Intercepted response',
  'application-unavailable': 'Application unavailable',
  'undetected-request-failure': 'Undetected request failure',
  'undetected-skipped-action': 'Undetected skipped action',
};

const outcomes: Record<SimulationOutcome, string> = {
  detected: 'Detected', missed: 'Missed', 'not-applied': 'Not applied', inconclusive: 'Inconclusive',
};

function countLabel(verdict: Verdict, count: number): string {
  if (verdict === 'no-simulation') return 'without simulations';
  if (verdict === 'needs-attention' && count > 1) return 'need attention';
  if (verdict === 'failed') return count === 1 ? 'test failed' : 'tests failed';
  return labels[verdict].toLowerCase();
}

function phase({ failurePhase, testBodyExecuted }: TestResult): string {
  const where = failurePhase === 'body' ? 'test body' : failurePhase;
  const ran = testBodyExecuted === null ? 'unknown' : testBodyExecuted ? 'yes' : 'no';
  return 'Failure phase: ' + where + '. Test body executed: ' + ran + '.';
}

const width = Math.max(...Object.values(labels).map((label) => label.length)) + 2;

/** The result as text for a terminal: one line per test, what was found under it, and a summary line. */
export function render(result: VerificationResult, options: { color: boolean }): string {
  const lines: string[] = [];
  for (const item of result.tests.toSorted(byPlace)) {
    const { test, verdict, findings, simulations } = item;
    const label = labels[verdict];
    const shown = options.color ? styleText(colors[verdict], label, { validateStream: false }) : label;
    const project = test.project ? ` (${test.project})` : '';
    lines.push(`${shown}${' '.repeat(width - label.length)}${test.file}:${test.line}  ${test.title.join(' › ')}${project}`);
    if (item.failurePhase) lines.push(' '.repeat(width) + phase(item));
    if (verdict === 'verified' || verdict === 'no-simulation') continue;
    for (const message of new Set([...findings, ...simulations].map((found) => found.message))) lines.push(' '.repeat(width) + message);
  }
  const counts = (Object.keys(labels) as Verdict[]).flatMap((verdict) => {
    const count = result.tests.filter((test) => test.verdict === verdict).length;
    if (count === 0) return [];
    return [`${count} ${countLabel(verdict, count)}`];
  });
  const total = `${result.tests.length} ${result.tests.length === 1 ? 'test' : 'tests'}`;
  lines.push('', counts.length > 0 ? `${total} evaluated: ${counts.join(', ')}.` : `${total}.`);
  return `${lines.join('\n')}\n`;
}

function byPlace(a: TestResult, b: TestResult): number {
  return a.test.file.localeCompare(b.test.file) || a.test.line - b.test.line || a.test.project.localeCompare(b.test.project);
}

const priority: Verdict[] = ['failed', 'needs-attention', 'inconclusive', 'verified', 'no-simulation'];

function escapeText(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

function evidence(item: TestResult): string {
  const { test, verdict, status, findings, simulations } = item;
  const formatLocation = (location?: { file: string; line: number; column: number }) =>
    location ? `<code>${escapeText(location.file)}:${location.line}:${location.column}</code>` : '';
  // A missed simulation is also a finding. Show its evidence once.
  const notes = findings.filter((finding) => !simulations.some((item) => item.message === finding.message))
    .map(({ code, message, location }) => `<p><b>${findingsByCode[code]}</b>${escapeText(message)}${formatLocation(location)}</p>`);
  for (const { simulation: plan, outcome, message } of simulations) {
    const save = plan.kind === 'failed-request';
    notes.push(`<p><b>${save ? 'Failed request' : 'Skipped action'} · ${outcomes[outcome]}</b>
      ${escapeText(message)}${save ? '' : formatLocation(plan.location)}</p>`);
  }
  if (item.failurePhase) notes.unshift('<p>' + phase(item) + '</p>');
  if (!notes.length) notes.push(verdict === 'failed'
    ? '<p>Check the initial Playwright run for the failure.</p>'
    : '<p>The test passed. Retest found no eligible action or write request.</p>');
  return `<details class="${colors[verdict]}">
    <summary><span class="badge">${labels[verdict]}</span>
      <span>${escapeText(test.title.join(' › '))}<code>${escapeText(test.file)}:${test.line}${test.project ? ' · ' + escapeText(test.project) : ''}</code></span>
    </summary>
    <div><small>Playwright · ${escapeText(status === 'timedOut' ? 'Timed out' : status.charAt(0).toUpperCase() + status.slice(1))}</small>${notes.join('')}</div>
  </details>`;
}

/** Only the public evidence belongs in an artifact. Runner errors can include local paths and arguments. */
export function renderHtml(result: VerificationResult): string {
  const tests = result.tests.toSorted((a, b) => priority.indexOf(a.verdict) - priority.indexOf(b.verdict) || byPlace(a, b));
  const counts = priority.map((verdict) => {
    const count = tests.filter((test) => test.verdict === verdict).length;
    return `<li class="${colors[verdict]}"><strong>${count}</strong>${labels[verdict]}</li>`;
  });
  const heading = result.error !== undefined ? 'Verification stopped' : `${tests.length} ${tests.length === 1 ? 'test' : 'tests'} evaluated`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>Retest · Verification report</title>
<style>
*{box-sizing:border-box}
body{margin:0;background:#f6f7fa;color:#172235;font:15px/1.5 system-ui,sans-serif}
main{max-width:950px;margin:auto;padding:clamp(18px,5vw,64px) 18px;overflow-wrap:anywhere}
header,summary,li{display:flex;align-items:center;gap:12px}
header{justify-content:space-between;border-bottom:1px solid #dbe0e8;padding-bottom:16px}
header b{font-size:20px;letter-spacing:-.7px}
header b:before{content:'✓';background:#2346d2;color:white;padding:2px 6px;border-radius:8px;margin-right:8px}
h1{font-size:clamp(26px,4vw,38px);letter-spacing:-.04em;margin:32px 0 16px}
ul,section{background:white;border:1px solid #dbe0e8;border-radius:14px;overflow:hidden}
ul{display:grid;grid-template-columns:repeat(5,1fr);list-style:none;padding:0;margin:0 0 28px}
li{flex-direction:column;align-items:flex-start;gap:0;font-size:13px;padding:16px 20px;color:#465269}
strong{color:var(--ink);font-size:26px;font-variant-numeric:tabular-nums}
.gray{--ink:#465269;--wash:#edf0f5}.red{--ink:#ad2a29;--wash:#ffefed}.green{--ink:#09674d;--wash:#e5f7ee}.yellow{--ink:#885011;--wash:#fff3d6}
details+details{border-top:1px solid #e5e9ef}
summary{list-style:none;cursor:pointer;font-weight:600;padding:18px 20px}
summary::-webkit-details-marker{display:none}
summary:hover,details[open]{background:#f9fbff}
summary:focus-visible{outline:2px solid #2346d2;outline-offset:-3px}
summary:after{content:'+';margin-left:auto;font:22px system-ui;color:#52617a}
details[open] summary:after{content:'−'}
.badge{color:var(--ink);background:var(--wash);border-radius:6px;font-size:13px;text-align:center;padding:4px;flex:0 0 136px}
small,code{color:#52617a;font-size:13px;font-weight:400}
code,p b{display:block;margin-top:4px}
div{padding:0 48px 20px 168px}
p{margin:12px 0 0}
@media(max-width:640px){
ul{grid-template-columns:repeat(2,1fr)}li{padding:10px 16px;flex-direction:row;gap:8px;align-items:center}
strong{font-size:20px}summary{display:grid;grid-template-columns:1fr auto;gap:8px;padding:16px}
summary span+span{grid-row:2;grid-column:1/-1}.badge{justify-self:start;padding:3px 8px}div{padding:0 16px 16px}
}
</style>
</head>
<body><main>
<header><b>Retest</b><small>${result.playwright ? 'Playwright ' + escapeText(result.playwright) + ' · ' : ''}Exit code ${result.exitCode}</small></header>
<h1>${heading}</h1>
${result.error !== undefined ? '<p>Check the terminal output for the reason.</p>' :
    `<ul aria-label="Verdicts">${counts.join('')}</ul><section aria-label="Tests">${tests.map(evidence).join('\n')}</section>`}
</main></body></html>\n`;
}
