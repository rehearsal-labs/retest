// The scene the Retest page opens on: one test driving an iPhone simulator app,
// a web app in Chrome and a Mac app, the README's own cross-platform test.
// Everything the stage draws is a pure function of the time into the scene, so
// the same markup draws the clean start, any moment of the run and the finished
// state the page is prerendered in.

/** The apps the test names, in the order it visits them, which is the order they stand in. */
export const STAGE_APPS = ['phone', 'web', 'desk'] as const;
export type StageApp = (typeof STAGE_APPS)[number];

export const STAGE_FILE = 'tests/sync.retest.ts';

// The test word for word as Retest's README has it (README.md, "One test across
// platforms", at Retest 8d70825), nothing added. It typechecks against Retest's
// public types with the README's own config
// (plans/retest/docs-rewrite-2026-10-15/stage-proof).
export const STAGE_SOURCE = `import { expect, secret, test } from '@rehearsal-labs/retest'

test('a task made on the phone shows up done on the desk', { apps: ['phone', 'web', 'desk'] }, async ({ phone, web, desk }) => {
  await phone.getByTestId('account-field').fill('ada')
  await phone.getByTestId('password-field').fill(secret('password'))
  await phone.getByTestId('sign-in-button').tap()
  await phone.getByTestId('new-task-title-field').fill('Release checklist')
  await phone.getByTestId('create-task-button').tap()
  await expect(phone.getByTestId('created-task-state')).toHaveText('Open')

  await web.goto('/')
  await web.getByTestId('account').fill('ada')
  await web.getByTestId('password').fill(secret('password'))
  await web.getByTestId('sign-in').click()
  await web.locator('[data-testid^="open-task-task-"]').click()
  await expect(web).toHaveURL(/\\/tasks\\/task-[0-9a-f]{12}$/)
  const id = /\\/tasks\\/(task-[0-9a-f]{12})$/.exec(await web.url())?.[1]
  if (id === undefined) throw new Error(\`The address names no task: \${await web.url()}\`)
  await web.getByTestId('edit-done').check()
  await web.getByTestId('save-task').click()

  await desk.getByTestId('account-field').fill('ada')
  await desk.getByTestId('password-field').fill(secret('password'))
  await desk.getByTestId('sign-in-button').click()
  await desk.getByTestId('task-id-field').fill(id)
  await desk.getByTestId('show-task-button').click()
  await expect(desk.getByTestId('selected-task-state')).toHaveText('Done')
})`;

// What `retest run` prints when this test passes, as Retest's own human
// reporter (src/reporters/human.ts) printed it from the events of a passing run
// on these three targets, each event checked against Retest's event schema
// (plans/retest/docs-rewrite-2026-10-15/stage-proof/print-output.ts makes it).
// Its text and spacing are the reporter's, unchanged: a run with a native app
// also holds its desktop and simulator, and says the native apps' network
// capture is unavailable. The times are one real run's step times laid end to
// end, and are no benchmark; the run folder is shortened the way the README
// shortens paths, and the blank line before the header and the two after the
// summary are left out.
export const STAGE_OUTPUT = `  retest 0.2.0

  tests/sync.retest.ts  1 test
  started web=chrome  Chrome 154.0.7195.41
  TaskPhone on iOS Simulator 26.5
  TaskDesk on macOS
    ✓ a task made on the phone shows up done on the desk  desk=macos (TaskDesk on macOS), phone=ios-simulator (TaskPhone on iOS Simulator 26.5)  37.5s
      holds the desktop of desk=macos and the simulator iPhone 17 (26.5) of phone=ios-simulator

  Tests        1 passed
  Checks       3 passed
  Diagnostics  2 unavailable captures · .retest/runs/…/diagnostics
  Time         1m 11s
  Output       .retest/runs/…
  Exit         0`;

/**
 * The two rows of the report the stage ends on, cut from it as they stand: how
 * many tests passed and the exit code. The stage shows no run time, since a
 * run with native apps takes a minute and would read as one test's speed.
 */
export const STAGE_SUMMARY = STAGE_OUTPUT.split('\n').filter(line => /^ {2}(?:Tests|Exit) /.test(line));

/** The id the service gave the phone's task, which the web reads from its address and the desk types. */
export const STAGE_TASK_ID = 'task-8b866b9bfba4';
export const STAGE_TITLE = 'Release checklist';
export const STAGE_ACCOUNT = 'ada';
/** How many dots a password field shows once the secret is typed. Never the secret's own length. */
export const STAGE_SECRET_DOTS = 10;

/** What a line of the test does, which decides how it is marked once it has run. */
export type StageStepKind = 'action' | 'check' | 'compute';

type StepName
  = | 'phone-account' | 'phone-password' | 'phone-sign-in' | 'phone-title' | 'phone-create' | 'phone-state'
    | 'web-goto' | 'web-account' | 'web-password' | 'web-sign-in' | 'web-open' | 'web-url' | 'web-id' | 'web-if'
    | 'web-done' | 'web-save'
    | 'desk-account' | 'desk-password' | 'desk-sign-in' | 'desk-task-id' | 'desk-show' | 'desk-state';

type StepSpec = {
  name: StepName;
  /** The line of STAGE_SOURCE it runs, from 1. */
  line: number;
  /** The app it acts on; a step that only computes acts on none. */
  app?: StageApp;
  kind: StageStepKind;
  ms: number;
  /** A breath after the step, where the test hands over to the next app. */
  rest?: number;
};

export type StageStep = StepSpec & { start: number; end: number };

/** A beat before the first step, as the run starts its apps. */
const LEAD_IN_MS = 900;
/** How long after the last step the run reports, so the last check is seen passing first. */
const REPORT_MS = 450;
/** How long after the last step the finished scene is whole. */
const OUTRO_MS = 700;
/** How long the finished scene holds before it plays again from the start. */
export const STAGE_HOLD_MS = 4000;

// Sign-ins are brisk; the hand-offs between apps get a breath, so the eye can
// follow the test from the phone to the web to the desk.
const STEP_SPECS: StepSpec[] = [
  { name: 'phone-account', line: 4, app: 'phone', kind: 'action', ms: 440 },
  { name: 'phone-password', line: 5, app: 'phone', kind: 'action', ms: 480 },
  { name: 'phone-sign-in', line: 6, app: 'phone', kind: 'action', ms: 520 },
  { name: 'phone-title', line: 7, app: 'phone', kind: 'action', ms: 820 },
  { name: 'phone-create', line: 8, app: 'phone', kind: 'action', ms: 520 },
  { name: 'phone-state', line: 9, app: 'phone', kind: 'check', ms: 620, rest: 620 },
  { name: 'web-goto', line: 11, app: 'web', kind: 'action', ms: 560 },
  { name: 'web-account', line: 12, app: 'web', kind: 'action', ms: 380 },
  { name: 'web-password', line: 13, app: 'web', kind: 'action', ms: 420 },
  { name: 'web-sign-in', line: 14, app: 'web', kind: 'action', ms: 560 },
  { name: 'web-open', line: 15, app: 'web', kind: 'action', ms: 640 },
  { name: 'web-url', line: 16, app: 'web', kind: 'check', ms: 560 },
  { name: 'web-id', line: 17, kind: 'compute', ms: 340 },
  { name: 'web-if', line: 18, kind: 'compute', ms: 280 },
  { name: 'web-done', line: 19, app: 'web', kind: 'action', ms: 560 },
  { name: 'web-save', line: 20, app: 'web', kind: 'action', ms: 600, rest: 680 },
  { name: 'desk-account', line: 22, app: 'desk', kind: 'action', ms: 380 },
  { name: 'desk-password', line: 23, app: 'desk', kind: 'action', ms: 420 },
  { name: 'desk-sign-in', line: 24, app: 'desk', kind: 'action', ms: 520 },
  { name: 'desk-task-id', line: 25, app: 'desk', kind: 'action', ms: 680 },
  { name: 'desk-show', line: 26, app: 'desk', kind: 'action', ms: 520 },
  { name: 'desk-state', line: 27, app: 'desk', kind: 'check', ms: 620 },
];

export const STAGE_STEPS: StageStep[] = STEP_SPECS.reduce<{ steps: StageStep[]; at: number }>(({ steps, at }, spec) => {
  const step = { ...spec, start: at, end: at + spec.ms };
  return { steps: [...steps, step], at: step.end + (spec.rest ?? 0) };
}, { steps: [], at: LEAD_IN_MS }).steps;

const LAST_STEP_END = STAGE_STEPS[STAGE_STEPS.length - 1]?.end ?? 0;

/** When the run has finished and reported: the moment the finished scene shows. */
export const STAGE_FLOW_MS = LAST_STEP_END + OUTRO_MS;
/** One whole loop: the run, then the hold on its result. */
export const STAGE_LOOP_MS = STAGE_FLOW_MS + STAGE_HOLD_MS;

const BY_NAME = new Map(STAGE_STEPS.map(step => [step.name, step]));

function stepNamed(name: StepName): StageStep {
  const step = BY_NAME.get(name);
  if (step === undefined) throw new Error(`The stage has no step ${name}.`);
  return step;
}

/** How far into a step the time is, from 0 before it starts to 1 once it has ended. */
function progress(time: number, name: StepName): number {
  const { start, end } = stepNamed(name);
  return Math.min(1, Math.max(0, (time - start) / (end - start)));
}

/** Whether the time has passed a share of a step: a tap lands, a page answers, a check passes. */
function reached(time: number, name: StepName, share = 1): boolean {
  return progress(time, name) >= share && time >= stepNamed(name).start;
}

function running(time: number, name: StepName): boolean {
  const { start, end } = stepNamed(name);
  return time >= start && time < end;
}

/** Whether the time is inside a window of a step, as shares of it. */
function during(time: number, name: StepName, from: number, to: number): boolean {
  const share = progress(time, name);
  return running(time, name) && share >= from && share < to;
}

// A field fills a letter at a time over the middle of its step, after a beat to
// focus it and with a beat at the end before the next step.
function typed(time: number, name: StepName, text: string): string {
  const share = (progress(time, name) - 0.12) / 0.72;
  return text.slice(0, Math.round(Math.min(1, Math.max(0, share)) * text.length));
}

function typedDots(time: number, name: StepName): number {
  return typed(time, name, '•'.repeat(STAGE_SECRET_DOTS)).length;
}

/** Which field a step is typing into, while it does. */
function typing<Field extends string>(time: number, fields: [StepName, Field][]): Field | null {
  return fields.find(([name]) => running(time, name))?.[1] ?? null;
}

// A click: the pointer sets off for its target as the step starts, presses it a
// little past the middle and the app answers just after.
const PRESS_FROM = 0.5;
const PRESS_TO = 0.68;
const ANSWERED = 0.72;

export type StagePointer<Target extends string> = { target: Target | null; pressed: boolean };

function pointer<Target extends string>(time: number, clicks: [StepName, Target][]): StagePointer<Target> {
  const current = [...clicks].reverse().find(([name]) => time >= stepNamed(name).start);
  if (current === undefined) return { target: null, pressed: false };
  const [name, target] = current;
  return { target, pressed: during(time, name, PRESS_FROM, PRESS_TO) };
}

/** How long a passed check keeps its mark on the element it checked. */
const MARK_MS = 900;

function marked(time: number, name: StepName): boolean {
  const { start, end } = stepNamed(name);
  const passedAt = start + (end - start) * 0.4;
  return time >= passedAt && time < passedAt + MARK_MS;
}

export type StagePhone = {
  screen: 'sign-in' | 'signed-in';
  account: string;
  password: number;
  title: string;
  typing: 'account' | 'password' | 'title' | null;
  created: boolean;
  /** The control a finger is on, while the tap lasts. */
  tap: 'sign-in' | 'create' | null;
  /** The created task's state, marked while its check passes. */
  passed: boolean;
};

export type StageWeb = {
  view: 'blank' | 'sign-in' | 'list' | 'task';
  address: 'blank' | 'home' | 'task';
  loading: boolean;
  account: string;
  password: number;
  typing: 'account' | 'password' | null;
  pointer: StagePointer<'sign-in' | 'open' | 'done' | 'save'>;
  done: boolean;
  saved: boolean;
  /** The address bar, marked while the address check passes. */
  passed: boolean;
};

export type StageDesk = {
  screen: 'sign-in' | 'signed-in';
  account: string;
  password: number;
  taskId: string;
  typing: 'account' | 'password' | 'task-id' | null;
  pointer: StagePointer<'sign-in' | 'show'>;
  shown: boolean;
  /** The shown task's state, marked while its check passes. */
  passed: boolean;
};

/** How a line of the test stands: not reached, running, run, or run and passed as a check. */
export type StageLineState = 'idle' | 'running' | 'done' | 'passed';

export type StageScene = {
  /** The app the test is acting on; none before the first step and once the run has ended. */
  active: StageApp | null;
  /** How much of the test has crossed each app and each hand-off between them, from 0 to 1. */
  progress: { phone: number; toWeb: number; web: number; toDesk: number; desk: number };
  phone: StagePhone;
  web: StageWeb;
  desk: StageDesk;
  /** Each line of STAGE_SOURCE, from the first. */
  lines: StageLineState[];
  /** The line the strip keeps in view, from 0: the running one, or the last one run. */
  focus: number;
  /** Whether the run has ended and the strip shows its summary in place of the test. */
  reported: boolean;
};

const SOURCE_LINES = STAGE_SOURCE.split('\n');

// The test hands over halfway through the breath between two apps; a step that
// only computes stays with the app around it.
function activeApp(time: number): StageApp | null {
  if (time < LEAD_IN_MS) return null;
  const index = STAGE_STEPS.findIndex(step => time < step.end + (step.rest ?? 0) / 2);
  if (index < 0) return null;
  return STAGE_STEPS.slice(index).find(step => step.app !== undefined)?.app ?? null;
}

function span(time: number, from: StepName, to: StepName): number {
  const start = stepNamed(from).start;
  const end = stepNamed(to).end;
  return Math.min(1, Math.max(0, (time - start) / (end - start)));
}

function handOff(time: number, from: StepName, to: StepName): number {
  const start = stepNamed(from).end;
  const end = stepNamed(to).start;
  return Math.min(1, Math.max(0, (time - start) / (end - start)));
}

function lineStates(time: number): StageLineState[] {
  const states: StageLineState[] = SOURCE_LINES.map(() => 'idle');
  for (const step of STAGE_STEPS) {
    if (time < step.start) continue;
    states[step.line - 1] = time < step.end ? 'running' : step.kind === 'check' ? 'passed' : 'done';
  }
  return states;
}

function focusLine(time: number): number {
  const current = [...STAGE_STEPS].reverse().find(step => time >= step.start);
  return current === undefined ? 2 : current.line - 1;
}

/** The whole scene at a time into the loop, in milliseconds. */
export function stageSceneAt(time: number): StageScene {
  return {
    active: activeApp(time),
    progress: {
      phone: span(time, 'phone-account', 'phone-state'),
      toWeb: handOff(time, 'phone-state', 'web-goto'),
      web: span(time, 'web-goto', 'web-save'),
      toDesk: handOff(time, 'web-save', 'desk-account'),
      desk: span(time, 'desk-account', 'desk-state'),
    },
    phone: {
      screen: reached(time, 'phone-sign-in', ANSWERED) ? 'signed-in' : 'sign-in',
      account: typed(time, 'phone-account', STAGE_ACCOUNT),
      password: typedDots(time, 'phone-password'),
      title: typed(time, 'phone-title', STAGE_TITLE),
      typing: typing(time, [['phone-account', 'account'], ['phone-password', 'password'], ['phone-title', 'title']]),
      created: reached(time, 'phone-create', ANSWERED),
      tap: during(time, 'phone-sign-in', 0.35, 0.95) ? 'sign-in' : during(time, 'phone-create', 0.35, 0.95) ? 'create' : null,
      passed: marked(time, 'phone-state'),
    },
    web: {
      view: reached(time, 'web-open', ANSWERED)
        ? 'task'
        : reached(time, 'web-sign-in', ANSWERED) ? 'list' : reached(time, 'web-goto', 0.6) ? 'sign-in' : 'blank',
      address: reached(time, 'web-open', ANSWERED) ? 'task' : reached(time, 'web-goto', 0.2) ? 'home' : 'blank',
      loading: during(time, 'web-goto', 0.2, 0.6) || during(time, 'web-open', ANSWERED - 0.04, ANSWERED + 0.12),
      account: typed(time, 'web-account', STAGE_ACCOUNT),
      password: typedDots(time, 'web-password'),
      typing: typing(time, [['web-account', 'account'], ['web-password', 'password']]),
      pointer: activeApp(time) === 'web'
        ? pointer(time, [['web-sign-in', 'sign-in'], ['web-open', 'open'], ['web-done', 'done'], ['web-save', 'save']])
        : { target: null, pressed: false },
      done: reached(time, 'web-done', ANSWERED),
      saved: reached(time, 'web-save', ANSWERED),
      passed: marked(time, 'web-url'),
    },
    desk: {
      screen: reached(time, 'desk-sign-in', ANSWERED) ? 'signed-in' : 'sign-in',
      account: typed(time, 'desk-account', STAGE_ACCOUNT),
      password: typedDots(time, 'desk-password'),
      taskId: typed(time, 'desk-task-id', STAGE_TASK_ID),
      typing: typing(time, [['desk-account', 'account'], ['desk-password', 'password'], ['desk-task-id', 'task-id']]),
      pointer: activeApp(time) === 'desk'
        ? pointer(time, [['desk-sign-in', 'sign-in'], ['desk-show', 'show']])
        : { target: null, pressed: false },
      shown: reached(time, 'desk-show', ANSWERED),
      passed: marked(time, 'desk-state'),
    },
    lines: lineStates(time),
    focus: focusLine(time),
    reported: time >= LAST_STEP_END + REPORT_MS,
  };
}
