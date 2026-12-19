<template>
  <!-- One coding-agent session, drawn as a card of the same family as the
       feature cards higher on the page: one lit surface with large corners
       and no box inside it, the bar, the steps and the message box all
       standing on it. The agents' sky rises softly from the foot, where each
       step arrives, and the card's rim catches it along the bottom edge. The
       bar names no one agent: the four the opening names stand in a small
       stack before the project's name. A person types a request; the agent writes a cart test, runs
       `npx retest verify` and reads Retest's report: the test missed a
       failure, because it still passed with its click skipped. The report
       keeps the CLI's own verdict words; the label beside each run uses the
       homepage's words. The agent says what it will change, edits the check,
       runs Retest again and gets a Verified verdict. Each step slides in at the foot
       of the session and pushes the earlier ones up, as a real session
       scrolls, and the oldest fade out under the bar. It plays once while in
       view and holds the result; the button in the bar pauses it or plays it
       again. A reader who asked for less motion sees the result, still.
       Screen readers get the session as one paragraph. -->
  <div ref="frame">
    <div class="agent-card @container relative isolate flex h-126 flex-col overflow-hidden rounded-3xl sm:h-108" :class="CHAPTERS.agents.ink">
      <div aria-hidden="true" class="agent-light pointer-events-none absolute inset-0 -z-10" />

      <div class="flex h-13 shrink-0 items-center gap-2 pt-1 pr-2.5 pl-4 text-foreground @md:pl-5">
        <!-- The four agents the opening names, as one small stack of round
             tiles: any of them could be running this session. -->
        <span aria-hidden="true" class="flex shrink-0 items-center">
          <span
            v-for="agent in AGENTS"
            :key="agent"
            class="agent-mark relative flex size-6 items-center justify-center rounded-full not-first:-ml-1"
          >
            <BrandMark brandColor class="size-3.5" :name="agent" />
          </span>
        </span>
        <span aria-hidden="true" class="ml-0.5 text-sm font-medium">Agent</span>
        <span aria-hidden="true" class="truncate font-mono text-xs text-muted-foreground">lamp-shop</span>
        <Button :aria-label="control.label" class="ml-auto text-muted-foreground" size="icon-xs" variant="ghost" @click="control.press">
          <component :is="control.icon" />
        </Button>
      </div>

      <div aria-hidden="true" class="agent-steps relative min-h-0 flex-1 overflow-hidden text-foreground">
        <!-- The steps stand on the card's floor; a step that arrives opens
             its row from nothing, which lifts the ones above it. -->
        <div class="absolute inset-x-0 bottom-0 px-4 pb-3 @md:px-5">
          <div
            v-for="step in STEPS"
            :key="step.at"
            class="grid transition-[grid-template-rows,opacity] duration-500 ease-out motion-reduce:transition-none"
            :class="reached(step.at) ? 'grid-rows-[1fr] opacity-100' : 'grid-rows-[0fr] opacity-0'"
          >
            <div class="min-h-0 overflow-hidden">
              <div class="pt-3.5">
                <p
                  v-if="step.kind === 'person'"
                  class="ml-auto w-fit max-w-[85%] rounded-2xl rounded-br-md bg-surface-2 px-3.5 py-2 text-sm text-foreground"
                >
                  {{ PROMPT }}
                </p>

                <p v-else-if="step.kind === 'agent'" class="text-pretty text-sm leading-relaxed text-foreground">
                  {{ step.text }}
                </p>

                <template v-else>
                  <p class="flex items-center gap-2 text-13">
                    <component :is="TOOLS[step.kind].icon" class="size-3.5 text-muted-foreground" />
                    <span class="font-medium text-foreground">{{ TOOLS[step.kind].verb }}</span>
                    <span v-if="step.kind !== 'run'" class="truncate font-mono text-xs text-muted-foreground">tests/cart.spec.ts</span>
                    <span v-else class="ml-auto inline-flex items-center gap-1.5 text-xs font-semibold" :class="runState(step).text">
                      <StatusMark :size="14" :status="runState(step).mark" />
                      {{ runState(step).label }}
                    </span>
                  </p>

                  <!-- Raised off the card as the feature cards' panels are. -->
                  <div class="mt-1.5 rounded-xl border border-border bg-card px-3 py-2 font-mono text-11 leading-4.5 shadow-xs">
                    <template v-if="step.kind === 'write'">
                      <div v-for="(line, index) in WRITTEN" :key="index" class="grid min-h-4.5 grid-cols-[1ch_minmax(0,1fr)] gap-x-2.5">
                        <span class="text-right text-muted-foreground/70">{{ index + 1 }}</span>
                        <RetestAgentCode :tokens="line" />
                      </div>
                    </template>

                    <template v-else-if="step.kind === 'edit'">
                      <div
                        v-for="line in DIFF"
                        :key="line.sign"
                        class="-mx-3 grid grid-cols-[1ch_1ch_minmax(0,1fr)] gap-x-2 px-3"
                        :class="DIFF_TONE[line.sign].row"
                      >
                        <span class="text-right text-muted-foreground/70">{{ line.number }}</span>
                        <span :class="DIFF_TONE[line.sign].sign">{{ line.sign }}</span>
                        <RetestAgentCode :tokens="line.tokens" />
                      </div>
                    </template>

                    <template v-else>
                      <p class="wrap-anywhere">
                        <span v-for="(token, at) in COMMAND" :key="at" :class="CODE_TONE_CLASS[token.tone]">{{ token.text }}</span>
                      </p>
                      <!-- The report as `src/report.ts` prints it: the
                           verdict padded to one column, the place and the
                           title, the finding under them, a blank line and
                           the count. A phone's narrow card sets the place
                           and the finding under the verdict instead. -->
                      <div
                        class="grid transition-[grid-template-rows,opacity] duration-500 ease-out motion-reduce:transition-none"
                        :class="reached(step.done) ? 'grid-rows-[1fr] opacity-100' : 'grid-rows-[0fr] opacity-0'"
                      >
                        <div class="min-h-0 overflow-hidden">
                          <div class="grid grid-cols-1 @md:grid-cols-[17ch_minmax(0,1fr)]">
                            <span class="font-semibold" :class="VERDICTS[step.verdict].text">{{ VERDICTS[step.verdict].report }}</span>
                            <span class="pl-[2ch] whitespace-pre-wrap wrap-anywhere text-foreground @md:pl-0">{{ TEST }}</span>
                            <span v-if="step.finding" class="pl-[2ch] text-foreground @md:col-start-2 @md:pl-0">{{ step.finding }}</span>
                          </div>
                          <p class="mt-4.5 text-foreground">{{ VERDICTS[step.verdict].summary }}</p>
                        </div>
                      </div>
                    </template>
                  </div>
                </template>
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- Where the person types, in the light at the card's foot. The arrow
           presses as the request goes. -->
      <div aria-hidden="true" class="shrink-0 px-4 pb-4 @md:px-5 @md:pb-5">
        <div class="flex items-end gap-2 rounded-2xl border border-border bg-card py-1.5 pr-1.5 pl-3.5 text-foreground shadow-xs">
          <p class="min-w-0 flex-1 py-1 text-sm">
            <template v-if="typing">
              <span class="text-foreground">{{ typed }}</span><span class="ml-px inline-block h-4 w-px translate-y-0.5 bg-foreground" />
            </template>
            <span v-else class="text-muted-foreground">Message the agent</span>
          </p>
          <span
            class="flex size-7 shrink-0 items-center justify-center rounded-full transition duration-200 motion-reduce:transition-none"
            :class="[typing ? 'bg-foreground text-background' : 'bg-muted text-muted-foreground', sending ? 'scale-90' : '']"
          >
            <ArrowUpIcon class="size-4" />
          </span>
        </div>
      </div>
    </div>

    <p class="sr-only">
      A coding agent session. A person asks: {{ PROMPT }} The agent writes the test in tests/cart.spec.ts and runs
      npx retest verify. Retest reports a missed failure: {{ FINDING }} The agent changes the check at line 6 to the
      cart count instead of the page title and runs npx retest verify again. The test now detects the failure.
    </p>
  </div>
</template>

<script setup lang="ts">
import type { BrandIconKey } from '~/utils/brand-icons';
import { ArrowUpIcon, FilePenLineIcon, FilePlusIcon, PauseIcon, PlayIcon, RotateCcwIcon, TerminalIcon } from '@lucide/vue';
import { highlight } from '~~/shared/highlight';
import { CHAPTERS } from '~/utils/chapters';

type Verdict = 'needs-attention' | 'verified';
type Mark = 'failed' | 'passed' | 'running';
type Step
  = | { kind: 'person'; at: number }
    | { kind: 'agent'; at: number; text: string }
    | { kind: 'write'; at: number }
    | { kind: 'edit'; at: number }
    | { kind: 'run'; at: number; done: number; verdict: Verdict; finding?: string };

/** Claude Code, Codex, Grok Build (Cursor's cube) and Antigravity, as the opening names them. */
const AGENTS: BrandIconKey[] = ['claude', 'openai', 'cursor', 'antigravity'];

const PROMPT = 'Write a test for adding a lamp to the cart.';
const FINDING = 'The test passed even when Retest skipped the click on line 5.';
/** The report's place and title, two spaces apart, as `src/report.ts` joins them. */
const TEST = 'tests/cart.spec.ts:3  adds a lamp to the cart';

/** When each part of the session happens, in milliseconds from the start. */
const TYPE_FROM = 500;
const TYPE_EACH = 32;
const SENT = 2600;
const END = 19400;

const STEPS: Step[] = [
  { kind: 'person', at: SENT },
  { kind: 'agent', at: 3500, text: 'I\'ll write the test, then check it with Retest.' },
  { kind: 'write', at: 4600 },
  { kind: 'run', at: 6600, done: 8800, verdict: 'needs-attention', finding: FINDING },
  { kind: 'agent', at: 11400, text: 'The page title stays the same when the click is skipped. I\'ll check the cart count instead.' },
  { kind: 'edit', at: 13200 },
  { kind: 'run', at: 15000, done: 17200, verdict: 'verified' },
  { kind: 'agent', at: 18600, text: 'Done. The test now fails when the click is skipped.' },
];

// The test as the agent first writes it: the click at line 5 and a check
// that holds whether or not the click did anything.
const WRITTEN = highlight([
  'import { expect, test } from \'@playwright/test\';',
  '',
  'test(\'adds a lamp to the cart\', async ({ page }) => {',
  '  await page.goto(\'/shop\');',
  '  await page.getByRole(\'button\', { name: \'Add to cart\' }).click();',
  '  await expect(page).toHaveTitle(\'Lamp shop\');',
  '});',
].join('\n'), 'typescript');

const DIFF = ([
  { number: 5, sign: ' ', code: '  await page.getByRole(\'button\', { name: \'Add to cart\' }).click();' },
  { number: 6, sign: '-', code: '  await expect(page).toHaveTitle(\'Lamp shop\');' },
  { number: 6, sign: '+', code: '  await expect(page.getByTestId(\'cart-count\')).toHaveText(\'1\');' },
] as const).map(line => ({ ...line, tokens: highlight(line.code, 'typescript')[0] ?? [] }));

const DIFF_TONE = {
  ' ': { row: '', sign: '' },
  '-': { row: 'bg-mark-fail/10', sign: 'text-mark-fail-text' },
  '+': { row: 'bg-mark-pass/10', sign: 'text-mark-pass-text' },
} as const;

const COMMAND = highlight('npx retest verify tests/cart.spec.ts', 'shell')[0] ?? [];

const TOOLS = {
  write: { verb: 'Write', icon: FilePlusIcon },
  edit: { verb: 'Edit', icon: FilePenLineIcon },
  run: { verb: 'Run', icon: TerminalIcon },
} as const;

/** `report` and `summary` are what the CLI prints; `label` is the homepage's word for the run's result. */
const VERDICTS: Record<Verdict, { label: string; report: string; summary: string; text: string; mark: Mark }> = {
  'needs-attention': { label: 'Needs attention', report: 'Needs attention', summary: '1 test evaluated: 1 needs attention.', text: 'text-mark-fail-text', mark: 'failed' },
  'verified': { label: 'Verified', report: 'Verified', summary: '1 test evaluated: 1 verified.', text: 'text-mark-pass-text', mark: 'passed' },
};

const frame = useTemplateRef<HTMLElement>('frame');
const { time, ended, playing, play, pause, replay } = useDemoClock({ duration: END, target: frame });

const reached = (at: number): boolean => time.value >= at;

const typing = computed(() => time.value >= TYPE_FROM && time.value < SENT);
const typed = computed(() => PROMPT.slice(0, Math.max(0, Math.floor((time.value - TYPE_FROM) / TYPE_EACH))));
const sending = computed(() => time.value >= SENT - 200 && time.value < SENT + 100);

function runState(step: Extract<Step, { kind: 'run' }>): { label: string; text: string; mark: Mark } {
  if (reached(step.done)) return VERDICTS[step.verdict];
  return { label: 'Running', text: 'font-medium text-muted-foreground', mark: 'running' };
}

const control = computed(() => {
  if (playing.value) return { label: 'Pause the session', icon: PauseIcon, press: pause };
  if (ended.value) return { label: 'Play the session again', icon: RotateCcwIcon, press: replay };
  return { label: 'Play the session', icon: PlayIcon, press: play };
});
</script>

<style scoped>
/* The card is the feature cards' recipe (RetestFeatureCard.vue), so the
   session reads as one of them. It carries the agents' sky as its text colour
   only so its own layers can light themselves with it; everything on it is
   set back to the page's colours in the template.

   By day the card is white, a breath of grey at the top, and its sky spills
   faintly onto the page under it. */
.agent-card {
  background: linear-gradient(to bottom, var(--surface-1), var(--card) 45%);
  box-shadow:
    0 1px 2px rgb(0 0 0 / 0.04),
    0 14px 28px -24px color-mix(in oklab, currentColor 45%, transparent);
}

/* At night the card sits a step above the page and deepens towards its foot,
   where the light is strongest. */
.dark .agent-card {
  background: linear-gradient(to bottom, oklch(0.17 0 0), oklch(0.135 0 0));
  box-shadow: 0 18px 36px -30px color-mix(in oklab, currentColor 45%, transparent);
}

/* The rim: a quiet hairline all round, brightest along the top and taking the
   sky along the bottom. Drawn as a ring so it follows the corners. */
.agent-card::after {
  position: absolute;
  inset: 0;
  padding: 1px;
  pointer-events: none;
  content: '';
  border-radius: inherit;
  background:
    radial-gradient(60% 55% at 50% 100%, color-mix(in oklab, currentColor 55%, transparent), transparent),
    linear-gradient(to bottom, oklch(0.88 0 0), var(--border) 40%);
  mask:
    linear-gradient(#000 0 0) content-box exclude,
    linear-gradient(#000 0 0);
  opacity: 0.85;
}

.dark .agent-card::after {
  background:
    radial-gradient(60% 55% at 50% 100%, color-mix(in oklab, currentColor 60%, transparent), transparent),
    linear-gradient(
      to bottom,
      color-mix(in oklch, var(--foreground) 16%, transparent),
      color-mix(in oklch, var(--foreground) 7%, transparent) 45%
    );
}

/* The sky, pooled behind the message box and the newest steps and rising
   softly up the card, all but gone by the bar. */
.agent-light {
  background:
    radial-gradient(85% 55% at 50% 100%, color-mix(in oklab, currentColor 13%, transparent), transparent),
    linear-gradient(to top, color-mix(in oklab, currentColor 5%, transparent), transparent 70%);
  opacity: 0.85;
}

.dark .agent-light {
  background:
    radial-gradient(85% 55% at 50% 100%, color-mix(in oklab, currentColor 19%, transparent), transparent),
    linear-gradient(to top, color-mix(in oklab, currentColor 7%, transparent), transparent 70%);
}

/* Each logo stands on a small round tile with a hairline edge. The wider
   ring in the card's own colour cuts each tile out of the one it overlaps. */
.agent-mark {
  background: var(--card);
  box-shadow:
    0 0 0 1px var(--border),
    0 0 0 2px var(--surface-1);
}

.dark .agent-mark {
  background: linear-gradient(180deg, oklch(0.26 0 0), oklch(0.2 0 0));
  box-shadow:
    inset 0 1px 0 rgb(255 255 255 / 0.1),
    0 0 0 1px rgb(255 255 255 / 0.08),
    0 0 0 2px oklch(0.17 0 0);
}

/* Older steps fade out under the bar instead of meeting a divider, so the
   bar stays on the same surface whatever colour the light gives it. */
.agent-steps {
  mask-image: linear-gradient(to bottom, transparent, #000 3.5rem);
}
</style>
