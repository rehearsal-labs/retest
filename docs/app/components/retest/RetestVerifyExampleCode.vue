<template>
  <!-- The example's editor and terminal in one window. The editor marks the
       line running now, the click Retest skips and the check's result. The
       terminal prints what Playwright and Retest really print for this test
       (a run on a copy of the shop), Playwright's blank lines and the "Next
       steps" left out. It holds six lines and keeps the newest in view, as a
       terminal does. Long lines scroll inside their panel. -->
  <div class="flex min-w-0 flex-col overflow-hidden rounded-xl border border-border bg-background shadow-lg shadow-foreground/5">
    <div class="flex h-9 shrink-0 items-center gap-3 border-b border-border bg-surface-1 px-4">
      <span aria-hidden="true" class="flex gap-1.5">
        <span v-for="dot in 3" :key="dot" class="size-2.5 rounded-full bg-border-strong" />
      </span>
      <span class="rounded-md border border-border bg-background px-2 py-px font-mono text-xs text-foreground">cart.spec.ts</span>
    </div>

    <pre class="min-h-37 overflow-x-auto py-2 font-mono text-xs leading-5.5 xl:text-13" tabindex="0"><code class="block min-w-max"><span
      v-for="row in rows"
      :key="row.key"
      class="relative flex items-center pr-4 transition-colors duration-200 motion-reduce:transition-none"
      :class="[ROW[row.diff ?? 'none'], running(row) ? 'bg-foreground/6' : '']"
    ><span
      aria-hidden="true"
      class="absolute inset-y-0 left-0 w-0.5 bg-current transition-opacity duration-200 motion-reduce:transition-none"
      :class="[CHAPTERS.verify.ink, running(row) ? '' : 'opacity-0']"
    /><span aria-hidden="true" class="w-9 shrink-0 pr-2 text-right text-muted-foreground tabular-nums select-none">{{ row.number }}</span><span
      aria-hidden="true"
      class="w-4 shrink-0 text-center select-none"
      :class="row.diff === '-' ? 'text-mark-fail-text' : 'text-mark-pass-text'"
    >{{ row.diff ?? ' ' }}</span><span v-if="row.diff" class="sr-only">{{ row.diff === '-' ? 'Removed: ' : 'Added: ' }}</span><span
      class="whitespace-pre transition-opacity duration-300 motion-reduce:transition-none"
      :class="[row.diff === '-' ? 'line-through decoration-mark-fail/60' : '', row.number === 3 && scene.skipped ? 'opacity-45' : '']"
    ><span v-for="(token, place) in TOKENS[row.code]" :key="place" :class="CODE_TONE_CLASS[token.tone]">{{ token.text }}</span></span><span
      v-if="row.number === 3"
      aria-hidden="true"
      class="ml-3 rounded-full bg-mark-fail/12 px-2 font-sans text-11 leading-5 font-medium text-mark-fail-text transition-opacity duration-300
        motion-reduce:transition-none"
      :class="scene.skipped ? '' : 'opacity-0'"
    >Skipped</span><span
      v-if="row.checks"
      aria-hidden="true"
      class="ml-3 flex items-center gap-1 font-sans text-11 font-medium transition-opacity duration-300 motion-reduce:transition-none"
      :class="[scene.check === 'failed' ? 'text-mark-fail-text' : 'text-mark-pass-text', scene.check ? '' : 'opacity-0']"
      data-verify-from
    ><StatusMark :size="14" :status="scene.check ?? 'passed'" />{{ checkLabel }}</span></span></code></pre>

    <div class="flex flex-1 flex-col border-t border-border bg-surface-1 font-mono text-xs">
      <p class="flex h-8 items-center px-4">
        <span class="text-muted-foreground select-none">$&nbsp;</span><span class="text-code-function">{{ OUTPUTS[stage]?.command }}</span>
      </p>
      <div class="h-29 overflow-x-auto overflow-y-hidden px-4 pb-2" tabindex="0">
        <div
          class="min-w-max leading-[1.125rem] text-foreground transition-transform duration-200 ease-out motion-reduce:transition-none"
          :style="{ transform: `translateY(-${scrolled * 1.125}rem)` }"
        >
          <p
            v-for="(line, row) in OUTPUTS[stage]?.lines"
            :key="`${stage}-${row}`"
            class="h-[1.125rem] whitespace-pre transition-opacity duration-150 motion-reduce:transition-none"
            :class="time < line.at ? 'opacity-0' : ''"
          ><span v-for="(part, place) in line.parts" :key="place" :class="TINT[part.tint]">{{ part.text }}</span></p>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import type { VerifyScene } from './RetestVerifyExample.vue';
import type { CodeToken } from '~~/shared/highlight';
import { highlight } from '~~/shared/highlight';
import { CHAPTERS } from '~/utils/chapters';

const props = defineProps<{ stage: number; time: number; scene: VerifyScene }>();

type Row = { key: string; code: string; number: number; diff?: '-' | '+'; checks?: true };
type Tint = 'plain' | 'muted' | 'pass' | 'fail';
type Line = { at: number; parts: { text: string; tint: Tint }[] };

const TEST = 'test(\'adds an item to the cart\', async ({ page }) => {';
const GOTO = '  await page.goto(\'/\')';
const CLICK = '  await page.getByRole(\'button\', { name: \'Add to cart\' }).click()';
const HEADING = '  await expect(page.getByRole(\'heading\')).toBeVisible()';
const COUNT = '  await expect(page.getByTestId(\'count\')).toHaveText(\'1\')';
const END = '})';

const TOKENS: Record<string, CodeToken[]> = Object.fromEntries(
  [TEST, GOTO, CLICK, HEADING, COUNT, END].map(code => [code, highlight(code, 'typescript')[0] ?? []]),
);

const ORIGINAL: Row[] = [
  { key: 'test', code: TEST, number: 1 },
  { key: 'goto', code: GOTO, number: 2 },
  { key: 'click', code: CLICK, number: 3 },
  { key: 'heading', code: HEADING, number: 4, checks: true },
  { key: 'end', code: END, number: 5 },
];
const IMPROVED: Row[] = [
  ...ORIGINAL.slice(0, 3),
  { key: 'heading', code: HEADING, number: 4, diff: '-' },
  { key: 'count', code: COUNT, number: 4, diff: '+', checks: true },
  { key: 'end', code: END, number: 5 },
];
const rows = computed(() => (props.stage === 2 ? IMPROVED : ORIGINAL));

const ROW = { 'none': '', '-': 'bg-mark-fail/8', '+': 'bg-mark-pass/10' } as const;
const TINT: Record<Tint, string> = { plain: '', muted: 'text-muted-foreground', pass: 'text-mark-pass-text', fail: 'text-mark-fail-text' };

const checkLabel = computed(() => {
  if (props.scene.check === 'failed') return 'Failed';
  return props.stage === 1 ? 'Still passed' : 'Passed';
});

function running(row: Row): boolean {
  return row.number === props.scene.line && row.diff !== '-';
}

function out(at: number, ...parts: [string, Tint?][]): Line {
  return { at, parts: parts.map(([text, tint]) => ({ text, tint: tint ?? 'plain' })) };
}

// Each line as a real run on a copy of the shop printed it, with the moment
// it shows. The moments follow the runs in RetestVerifyExample.vue: Playwright
// prints the pass once the run is done, and Retest prints the report after
// its run with the click skipped.
function playwright(at: number, test: string, total: string): Line[] {
  return [
    out(150, ['Running 1 test using 1 worker']),
    out(at, ['  ✓', 'pass'], ['  1 ', 'muted'], ['cart.spec.ts:1:1 › adds an item to the cart'], [` (${test})`, 'muted']),
    out(at + 100, ['  1 passed', 'pass'], [` (${total})`, 'muted']),
  ];
}

function again(compare: number, skip: number): Line[] {
  return [
    out(compare, ['Running comparison…', 'muted']),
    out(skip, ['Simulating a skipped action…', 'muted']),
  ];
}

const PLACE = 'cart.spec.ts:1  adds an item to the cart';
const OUTPUTS: { command: string; lines: Line[] }[] = [
  { command: 'npx playwright test', lines: playwright(1800, '93ms', '488ms') },
  {
    command: 'npx retest verify',
    lines: [
      out(0, ['Running Playwright tests…', 'muted']),
      ...playwright(400, '95ms', '488ms'),
      ...again(700, 1000),
      out(2500, ['Needs attention', 'fail'], [`  ${PLACE}`]),
      out(2550, [`${' '.repeat(17)}The test passed even when Retest skipped the click on line 3.`]),
      out(2550, ['']),
      out(2700, ['1 test evaluated: 1 needs attention.']),
    ],
  },
  {
    command: 'npx retest verify',
    lines: [
      out(0, ['Running Playwright tests…', 'muted']),
      ...playwright(1350, '97ms', '483ms'),
      ...again(1650, 1900),
      out(3250, ['Verified', 'pass'], [`         ${PLACE}`]),
      out(3250, ['']),
      out(3400, ['1 test evaluated: 1 verified.']),
    ],
  },
];

/** The terminal shows six lines; once more have printed, the oldest move up out of view. */
const scrolled = computed(() => {
  const printed = OUTPUTS[props.stage]?.lines.filter(line => props.time >= line.at).length ?? 0;
  return Math.max(0, printed - 6);
});
</script>
