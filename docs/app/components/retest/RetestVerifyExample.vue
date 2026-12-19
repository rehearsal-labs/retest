<template>
  <!-- One test from the wall above, "adds an item to the cart", in three
       stages the reader picks: Playwright passes the test; Retest skips its
       click and the test still passes; the improved test fails without the
       click. Each stage plays its run once, with the editor, the terminal,
       the shop and the result in step, then holds still. With less motion
       asked for, each stage shows its end at once. Wide screens set the
       code beside the shop, and a line joins the check to what it checks;
       a middle screen sets the shop and the result side by side over the
       code; a phone stacks the shop, the result, then the code. -->
  <section id="verify" aria-labelledby="verify-heading" class="scroll-mt-20 pt-24 md:pt-28 lg:pt-36">
    <div class="site-container">
      <Reveal class="flex flex-col items-center text-center">
        <RetestChapterLabel chapter="verify" />
        <h2 id="verify-heading" class="display mt-4 text-balance text-3xl leading-tight text-foreground md:text-4xl">
          Verify what your tests actually catch.
        </h2>
        <p class="mt-3 max-w-2xl text-pretty text-lg leading-relaxed text-muted-foreground">
          Retest simulates failures in the browser and shows you how your tests respond when the application behaves
          differently.
        </p>
      </Reveal>

      <Reveal class="mt-6" :delay="0.08">
        <div ref="frame">
          <!-- The stages as the install pill draws its command: a pill on the
               raised surface with a hairline ring, and the chosen stage lit by
               a pill that glides to it, as the install picker's highlight does,
               with its number in the copy button's colours. A phone's tabs are
               too narrow for a number and a name, so there they show the name
               alone, which may wrap, in a rounded box. -->
          <div
            aria-label="Stages of the example"
            class="relative mx-auto grid max-w-xl grid-cols-3 gap-1 rounded-3xl bg-surface-2 p-1 ring-1
              ring-border ring-inset sm:rounded-full"
            role="tablist"
            @keydown="move"
          >
            <span
              aria-hidden="true"
              class="absolute inset-y-1 left-1 w-[calc((100%-1rem)/3)] rounded-2xl bg-background ring-1 ring-border
                shadow-xs transition-transform duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none
                sm:rounded-full dark:bg-surface-1 dark:ring-border-strong"
              :style="{ transform: `translateX(calc(${active} * (100% + 0.25rem)))` }"
            />
            <button
              v-for="(each, index) in STAGES"
              :id="`verify-tab-${index}`"
              :key="each.name"
              aria-controls="verify-panel"
              :aria-selected="index === active"
              class="relative flex min-h-11 items-center justify-center gap-2 rounded-2xl px-1.5 py-1 text-center text-13 font-medium
                transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary
                sm:min-h-10 sm:rounded-full sm:px-3 sm:text-left sm:text-sm"
              :class="index === active ? 'text-foreground' : 'text-muted-foreground hover:text-foreground'"
              :data-verify-tab="index + 1"
              role="tab"
              :tabindex="index === active ? 0 : -1"
              type="button"
              @click="pick(index)"
            >
              <span
                aria-hidden="true"
                class="hidden size-6 shrink-0 items-center justify-center rounded-full text-11 font-semibold tabular-nums
                  transition-colors sm:flex"
                :class="index === active ? 'bg-primary text-primary-foreground' : 'text-muted-foreground ring-1 ring-border ring-inset'"
              >{{ index + 1 }}</span>
              <span class="leading-tight">{{ each.name }}</span>
            </button>
          </div>

          <!-- The stage: no dots, only a soft violet light behind the editor and the browser. -->
          <div class="verify-stage relative isolate mt-4 overflow-hidden rounded-2xl border border-border">
            <div aria-hidden="true" class="verify-glow absolute top-[8%] left-[6%] -z-10 h-[85%] w-[55%]" :class="CHAPTERS.verify.ink" />
            <div aria-hidden="true" class="verify-glow absolute top-0 right-[4%] -z-10 h-[60%] w-[38%]" :class="CHAPTERS.verify.ink" />

            <div
              id="verify-panel"
              ref="panel"
              :aria-labelledby="`verify-tab-${active}`"
              class="relative grid gap-3 p-3 sm:p-4 md:grid-cols-2 lg:grid-cols-[minmax(0,1.45fr)_minmax(0,1fr)]"
              role="tabpanel"
            >
              <RetestVerifyExampleCode
                class="order-3 md:col-span-2 lg:order-0 lg:col-span-1 lg:row-span-2"
                :scene="scene"
                :stage="active"
                :time="time"
              />
              <RetestVerifyExamplePreview :scene="scene" />

              <!-- The result: what the run shows, then the way on. The three
                   stages share one cell, so the panel keeps one size. -->
              <div class="grid rounded-xl border border-border bg-background p-4 shadow-lg shadow-foreground/5">
                <div
                  v-for="(each, index) in STAGES"
                  :key="each.name"
                  :aria-hidden="index !== active"
                  class="col-start-1 row-start-1 transition-[opacity,visibility] duration-300 motion-reduce:transition-none"
                  :class="index === active ? 'visible opacity-100' : 'invisible opacity-0'"
                >
                  <div class="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
                    <p class="flex items-center gap-2 text-base font-semibold" :class="ended ? TONE[each.tone] : 'text-muted-foreground'">
                      <StatusMark :size="20" :status="ended ? each.tone : 'running'" />
                      {{ ended ? each.result : 'Running' }}
                    </p>
                    <button
                      class="order-last inline-flex h-8 items-center gap-1.5 rounded-full bg-foreground pr-2.5 pl-3.5 text-13 font-medium
                        text-background transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2
                        focus-visible:outline-primary lg:order-0"
                      :tabindex="index === active ? 0 : -1"
                      type="button"
                      @click="pick((index + 1) % STAGES.length)"
                    >
                      {{ each.next }}
                      <component :is="index === STAGES.length - 1 ? RotateCcwIcon : ArrowRightIcon" aria-hidden="true" class="size-4" />
                    </button>
                    <p class="w-full text-sm leading-relaxed text-pretty text-foreground">{{ each.said }}</p>
                  </div>
                </div>
              </div>

              <!-- On a wide screen a line joins the check in the editor to what it checks in the shop. -->
              <svg
                v-if="link"
                aria-hidden="true"
                class="pointer-events-none absolute inset-0 z-10 size-full overflow-visible"
                :class="scene.check === 'failed' ? 'text-mark-fail' : 'text-mark-pass'"
              >
                <path :key="link.path" class="verify-link" :d="link.path" fill="none" stroke="currentColor" stroke-linecap="round" stroke-width="1.5" />
                <circle :cx="link.from.x" :cy="link.from.y" fill="currentColor" r="3" />
                <circle :cx="link.to.x" :cy="link.to.y" fill="currentColor" r="3" />
              </svg>
            </div>
          </div>
        </div>
      </Reveal>
    </div>
  </section>
</template>

<script setup lang="ts">
import { ArrowRightIcon, RotateCcwIcon } from '@lucide/vue';
import { CHAPTERS } from '~/utils/chapters';

/** One run of the test in a stage, in milliseconds from the stage's start. */
type Run = { goto: number; click: number; check: number; done: number; skip: boolean; passes: boolean };
type Stage = {
  name: string;
  result: string;
  tone: 'passed' | 'failed';
  said: string;
  next: string;
  /** What the test's check looks at in the shop. */
  target: 'heading' | 'count';
  runs: Run[];
  /** When the result shows, just after the terminal's last line. */
  end: number;
};

/** What the reader sees at one moment of a stage. The editor and the shop both draw from it. */
export type VerifyScene = {
  /** The line of the test running now, as numbered in the editor. */
  line: number | null;
  target: Stage['target'];
  skipped: boolean;
  pointing: boolean;
  pressed: boolean;
  count: number;
  check: 'passed' | 'failed' | null;
  /** The second stage's empty cart, which the test missed. */
  missed: boolean;
};

// The second and third stages run the test twice in the shop as Retest
// does: as written, which the terminal's first lines report, then with the
// click skipped. The second stage shows only the skipped run.
const STAGES: [Stage, ...Stage[]] = [
  {
    name: 'Original test',
    result: 'Passed in Playwright',
    tone: 'passed',
    said: 'The test adds a lamp to the cart and checks that the shop heading is visible.',
    next: 'Next: Verification',
    target: 'heading',
    runs: [{ goto: 300, click: 700, check: 1300, done: 1700, skip: false, passes: true }],
    end: 2100,
  },
  {
    name: 'Verification',
    result: 'Skipped action · Missed',
    tone: 'failed',
    said: 'Retest skips the click. The cart stays empty, but the heading is still visible and the test passes.',
    next: 'Next: Improved test',
    target: 'heading',
    runs: [{ goto: 1100, click: 1400, check: 1900, done: 2300, skip: true, passes: true }],
    end: 2900,
  },
  {
    name: 'Improved test',
    result: 'Skipped action · Detected',
    tone: 'passed',
    said: 'The improved test checks the cart count. When Retest skips the click, the assertion fails as expected.',
    next: 'Replay example',
    target: 'count',
    runs: [
      { goto: 250, click: 550, check: 1000, done: 1300, skip: false, passes: true },
      { goto: 2000, click: 2250, check: 2700, done: 3100, skip: true, passes: false },
    ],
    end: 3550,
  },
];

const TONE = { passed: 'text-mark-pass-text', failed: 'text-mark-fail-text' } as const;
/** After a click starts, when it lands and when the shop shows its answer; after a check starts, when it is decided. */
const PRESS = 350;
const ANSWER = 450;
const DECIDED = 250;
const LONGEST = Math.max(...STAGES.map(each => each.end));

const frame = useTemplateRef<HTMLElement>('frame');
const panel = useTemplateRef<HTMLElement>('panel');
const reducedMotion = usePreferredReducedMotion();
const { time, replay, seek } = useDemoClock({ duration: LONGEST, target: frame });
const active = ref(0);

const stage = computed(() => STAGES[active.value] ?? STAGES[0]);
const ended = computed(() => time.value >= stage.value.end);

const scene = computed<VerifyScene>(() => {
  const now = time.value;
  const { runs, target } = stage.value;
  const idle: VerifyScene = { line: null, target, skipped: false, pointing: false, pressed: false, count: 0, check: null, missed: false };
  const run = runs.findLast(each => now >= each.goto);
  if (!run) return idle;
  const going = now < run.done;
  const landed = now >= run.click + PRESS;
  return {
    ...idle,
    line: !going ? null : now >= run.check ? 4 : now >= run.click ? 3 : 2,
    skipped: run.skip && landed,
    pointing: now >= run.click && going,
    pressed: !run.skip && landed && now < run.click + PRESS + 160,
    count: !run.skip && now >= run.click + ANSWER ? 1 : 0,
    check: now >= run.check + DECIDED ? (run.passes ? 'passed' : 'failed') : null,
    missed: active.value === 1 && now >= run.done + 100,
  };
});

function pick(index: number) {
  active.value = index;
  if (reducedMotion.value === 'reduce') seek(LONGEST);
  else replay();
}

// The arrow keys, Home and End move between the stages, as in any tab list.
function move(event: KeyboardEvent) {
  const last = STAGES.length - 1;
  const steps: Record<string, number> = {
    ArrowRight: active.value === last ? 0 : active.value + 1,
    ArrowDown: active.value === last ? 0 : active.value + 1,
    ArrowLeft: active.value === 0 ? last : active.value - 1,
    ArrowUp: active.value === 0 ? last : active.value - 1,
    Home: 0,
    End: last,
  };
  const next = steps[event.key];
  if (next === undefined) return;
  event.preventDefault();
  pick(next);
  nextTick(() => document.getElementById(`verify-tab-${next}`)?.focus());
}

// The line from the check's mark in the editor to the element it checks,
// measured in the panel. Only where the two columns stand side by side and
// the mark is not scrolled out of the editor.
const wide = useMediaQuery('(min-width: 64rem)');
const link = ref<{ path: string; from: { x: number; y: number }; to: { x: number; y: number } } | null>(null);

function measure() {
  const box = panel.value;
  const from = box?.querySelector<HTMLElement>('[data-verify-from]');
  const to = box?.querySelector<HTMLElement>('[data-verify-to]');
  const code = from?.closest('pre');
  if (!wide.value || !scene.value.check || !box || !from || !to || !code) {
    link.value = null;
    return;
  }
  const outer = box.getBoundingClientRect();
  const start = from.getBoundingClientRect();
  const end = to.getBoundingClientRect();
  if (start.right > code.getBoundingClientRect().right) {
    link.value = null;
    return;
  }
  const a = { x: start.right + 6 - outer.left, y: start.top + start.height / 2 - outer.top };
  const b = { x: end.left - 10 - outer.left, y: end.top + end.height / 2 - outer.top };
  const bend = Math.max(24, (b.x - a.x) / 2);
  link.value = { path: `M ${a.x} ${a.y} C ${a.x + bend} ${a.y}, ${b.x - bend} ${b.y}, ${b.x} ${b.y}`, from: a, to: b };
}

watch(() => [active.value, scene.value.check, wide.value], () => nextTick(measure));
useResizeObserver(panel, measure);
</script>

<style scoped>
.verify-stage {
  background: linear-gradient(to bottom, var(--surface-1), var(--surface-2));
}

.dark .verify-stage {
  background: var(--surface-1);
  box-shadow: inset 0 1px 0 color-mix(in oklch, var(--foreground) 7%, transparent);
}

/* The chapter's violet, soft and wide, behind the windows. */
.verify-glow {
  background: radial-gradient(closest-side, color-mix(in oklch, currentColor 16%, transparent), transparent);
  filter: blur(28px);
}

.dark .verify-glow {
  background: radial-gradient(closest-side, color-mix(in oklch, currentColor 20%, transparent), transparent);
}

@media (prefers-reduced-motion: no-preference) {
  .verify-link {
    stroke-dasharray: 1000;
    animation: verify-draw 500ms ease-out;
  }
}

@keyframes verify-draw {
  from {
    stroke-dashoffset: 1000;
  }

  to {
    stroke-dashoffset: 0;
  }
}
</style>
