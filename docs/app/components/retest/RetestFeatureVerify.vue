<template>
  <!-- The verification card's picture: a small profile settings app beside
       the test's result. In the app the name is typed in and Save changes is
       pressed; Retest's violet badge in the window's bar says it is
       simulating a failed save, and the app answers with its own red error.
       Beside it Playwright reports the test as passed, and Retest's finding
       lands under that result. A thin violet line runs from the app's error
       and another from the passing result, and both end in the finding, so
       the two facts that contradict each other lead to the one conclusion.
       The error and the passing result stay on screen together, which is
       also how the picture rests. It plays each time it comes into view;
       with less motion asked for it stands finished. On a narrow card the
       result stacks under the app and the lines meet down its left edge.
       Nothing glows. -->
  <div ref="root" class="@container w-full self-stretch py-1">
    <p class="sr-only">
      In a profile settings form the name changes to Alex Morgan and Save changes is pressed. Retest simulates a failed
      save, and the app shows Couldn't save changes. Playwright still reports the test as passed, so Retest detected a
      missed failure.
    </p>

    <div
      ref="stage"
      aria-hidden="true"
      class="relative grid gap-3 @lg:grid-cols-[minmax(0,1.12fr)_minmax(0,1fr)] @lg:gap-6"
    >
      <div class="flex flex-col overflow-hidden rounded-xl border border-border bg-background shadow-lg shadow-foreground/5">
        <div class="flex h-9 items-center gap-3 border-b border-border bg-surface-1 pr-1.5 pl-3">
          <span class="flex gap-1.5">
            <span v-for="dot in 3" :key="dot" class="size-2.5 rounded-full bg-border-strong" />
          </span>
          <span
            class="simulating ml-auto inline-flex h-6 min-w-0 items-center gap-1.5 rounded-full pr-2.5 pl-1 text-xs font-medium
              text-violet-700 dark:text-violet-300"
            :class="[EASE, simulating ? '' : 'translate-x-1 opacity-0']"
          >
            <RehearsalLogo class="size-4 shrink-0" />
            <span class="truncate">Simulating failed save</span>
          </span>
        </div>

        <div class="flex flex-1">
          <!-- The app's own sections, so the window reads as a real settings
               page rather than a lone form. Too narrow a card leaves them out. -->
          <div class="hidden w-11 shrink-0 flex-col items-center gap-1 border-r border-border bg-surface-1 py-3 @sm:flex">
            <span
              v-for="(icon, index) in SECTIONS"
              :key="index"
              class="flex size-7 items-center justify-center rounded-lg"
              :class="index === 0 ? 'bg-surface-2 text-foreground' : 'text-muted-foreground'"
            >
              <component :is="icon" class="size-3.5" />
            </span>
          </div>

          <div ref="screen" class="relative flex min-w-0 flex-1 flex-col px-4 pt-3.5 pb-4">
            <p class="text-sm font-semibold text-foreground">Profile settings</p>
            <p class="mt-3 text-xs font-medium text-muted-foreground">Name</p>
            <div
              class="mt-1.5 flex h-8 items-center rounded-lg border bg-background px-2.5 text-13 text-foreground"
              :class="[EASE, focused ? 'border-ring ring-3 ring-ring/20' : 'border-border']"
            >
              <span class="truncate whitespace-pre">{{ typed }}</span>
              <span v-if="focused" class="verify-caret ml-px h-4 w-px shrink-0 bg-foreground" />
            </div>
            <span
              class="mt-3 inline-flex h-8 w-fit items-center rounded-lg bg-primary px-3 text-13 font-medium text-primary-foreground
                transition-[scale,opacity] duration-150 motion-reduce:transition-none"
              :class="[pressed ? 'scale-95' : '', saving ? 'opacity-60' : '']"
              data-stage-target="save"
            >Save changes</span>
            <p
              ref="errorRow"
              class="mt-3 flex h-8 items-center gap-2 rounded-lg bg-mark-fail/10 px-2.5 text-13 font-medium text-mark-fail-text ring-1
                ring-mark-fail/20 ring-inset"
              :class="[EASE, failed ? '' : 'opacity-0']"
            >
              <CircleXIcon class="size-3.5 shrink-0 text-mark-fail" />
              <span class="truncate">Couldn't save changes</span>
            </p>
            <RetestStagePointer :container="screen" :pressed="pressed" :target="pointing ? 'save' : null" />
          </div>
        </div>
      </div>

      <!-- The result: Playwright's verdict, then Retest's finding, the
           conclusion, larger and in Retest's violet. -->
      <div class="flex flex-col gap-6 @lg:justify-between @lg:gap-3 @lg:pt-9">
        <div
          ref="resultRow"
          class="flex h-11 items-center gap-2.5 rounded-xl border border-border bg-background px-3.5 shadow-xs"
        >
          <BrandMark brandColor class="size-4 shrink-0" name="playwright" />
          <span class="truncate text-13 font-medium text-foreground">Playwright</span>
          <!-- While the test runs the loader says so, in the agent session's
               words, then the verdict replaces it. -->
          <span
            class="ml-auto inline-flex shrink-0 items-center gap-1.5 text-13 font-medium"
            :class="[EASE, passed ? 'text-mark-pass-text' : 'text-muted-foreground']"
          >
            <StatusMark :size="14" :status="passed ? 'passed' : 'running'" />
            {{ passed ? 'Test passed' : 'Running' }}
          </span>
        </div>

        <div
          ref="findingBox"
          class="verify-finding flex items-center gap-3 rounded-xl py-3.5 pr-4 pl-3.5"
          :class="[EASE, found ? '' : 'opacity-0']"
        >
          <span class="flex size-9 shrink-0 items-center justify-center rounded-lg bg-violet-500/12 text-violet-600 dark:text-violet-300">
            <TriangleAlertIcon class="size-4.5" />
          </span>
          <p class="text-base leading-6 font-medium text-balance text-violet-950 dark:text-violet-100">
            Retest detected a missed failure
          </p>
        </div>
      </div>

      <svg
        v-if="links.length"
        class="pointer-events-none absolute inset-0 size-full overflow-visible text-violet-500 dark:text-violet-400"
        fill="none"
      >
        <template v-for="line in links" :key="line.name">
          <path
            class="verify-link"
            :d="line.path"
            :data-drawn="found ? '' : undefined"
            pathLength="1"
            stroke="currentColor"
            stroke-linecap="round"
            stroke-linejoin="round"
            stroke-opacity="0.7"
            stroke-width="1.25"
          />
          <circle :class="[EASE, found ? '' : 'opacity-0']" :cx="line.from.x" :cy="line.from.y" fill="currentColor" r="2.5" />
        </template>
      </svg>
    </div>
  </div>
</template>

<script setup lang="ts">
import { BellIcon, CircleXIcon, LockKeyholeIcon, TriangleAlertIcon, UserRoundIcon } from '@lucide/vue';

interface Point {
  x: number;
  y: number;
}

interface Link {
  name: string;
  path: string;
  from: Point;
}

const NAME = 'Alex Morgan';

/** The app's sections in its sidebar; profile is the open one. */
const SECTIONS = [UserRoundIcon, BellIcon, LockKeyholeIcon];

/** When each part of the run happens, in milliseconds from the start. */
const AT = {
  focus: 350,
  type: 550,
  letter: 75,
  point: 1500,
  press: 1950,
  simulate: 2400,
  error: 3150,
  passed: 3950,
  found: 4800,
} as const;
const PRESS_MS = 170;
const END = AT.found;

const EASE = 'transition-[color,background-color,border-color,box-shadow,opacity,transform,translate] duration-300 '
  + 'motion-reduce:transition-none';

// The prerendered page and a reader who asked for less motion see it finished.
const time = ref<number>(END);

const typed = computed(() => {
  const letters = Math.floor((time.value - AT.type) / AT.letter) + 1;
  return NAME.slice(0, Math.max(0, Math.min(NAME.length, letters)));
});
const focused = computed(() => time.value >= AT.focus && time.value < AT.press);
const pointing = computed(() => time.value >= AT.point && time.value < AT.simulate + 300);
const pressed = computed(() => time.value >= AT.press && time.value < AT.press + PRESS_MS);
const saving = computed(() => time.value >= AT.press && time.value < AT.error);
const simulating = computed(() => time.value >= AT.simulate);
const failed = computed(() => time.value >= AT.error);
const passed = computed(() => time.value >= AT.passed);
const found = computed(() => time.value >= AT.found);

const root = useTemplateRef<HTMLElement>('root');
const stage = useTemplateRef<HTMLElement>('stage');
const screen = useTemplateRef<HTMLElement>('screen');
const errorRow = useTemplateRef<HTMLElement>('errorRow');
const resultRow = useTemplateRef<HTMLElement>('resultRow');
const findingBox = useTemplateRef<HTMLElement>('findingBox');

// It plays once it is well inside the window, not as its top edge appears.
const visible = useElementVisibility(root, { rootMargin: '0px 0px -25% 0px' });
const motion = usePreferredReducedMotion();
let frame = 0;
let origin = 0;

function tick(now: number) {
  time.value = Math.min(END, now - origin);
  if (time.value < END) frame = requestAnimationFrame(tick);
}

// Out of view it waits at the start, so it plays from the first letter each
// time it comes back.
function follow(inView: boolean) {
  cancelAnimationFrame(frame);
  if (motion.value === 'reduce') {
    time.value = END;
    return;
  }
  time.value = 0;
  if (!inView) return;
  origin = performance.now();
  frame = requestAnimationFrame(tick);
}

/** How far outside the picture the lines run on a narrow card, and how round they turn. */
const GUTTER = 10;
const BEND = 6;
/** The space left between a line's end and what it meets. */
const CLEAR = 5;

const links = ref<Link[]>([]);

// The lines are measured from the laid-out picture, since where the error and
// the finding stand depends on the card's width. Nothing in the run moves
// them: every part keeps its place and only fades in.
function measure() {
  const box = stage.value?.getBoundingClientRect();
  const error = errorRow.value?.getBoundingClientRect();
  const result = resultRow.value?.getBoundingClientRect();
  const finding = findingBox.value?.getBoundingClientRect();
  if (!box || !error || !result || !finding) {
    links.value = [];
    return;
  }
  const x = (value: number) => Math.round((value - box.left) * 2) / 2;
  const y = (value: number) => Math.round((value - box.top) * 2) / 2;
  const findingMiddle = y(finding.top + finding.height / 2);

  // Side by side: from the error across into the finding's side, and from
  // the passing result straight down into its top.
  if (finding.left > error.right) {
    const start = { x: x(error.right) + CLEAR, y: y(error.top + error.height / 2) };
    const end = { x: x(finding.left) - CLEAR, y: findingMiddle };
    const reach = (end.x - start.x) / 2;
    const down = { x: x(result.left + result.width / 2), y: y(result.bottom) + CLEAR };
    links.value = [
      {
        name: 'error',
        path: `M ${start.x} ${start.y} C ${start.x + reach} ${start.y}, ${end.x - reach} ${end.y}, ${end.x} ${end.y}`,
        from: start,
      },
      { name: 'result', path: `M ${down.x} ${down.y} V ${y(finding.top) - CLEAR}`, from: down },
    ];
    return;
  }

  // Stacked: the error's line leaves the app to the left, runs down past the
  // result, where the result's own line joins it, and turns into the finding.
  const edge = -GUTTER;
  const start = { x: x(error.left) - CLEAR, y: y(error.top + error.height / 2) };
  const join = { x: edge, y: y(result.top + result.height / 2) };
  links.value = [
    {
      name: 'error',
      path: `M ${start.x} ${start.y} H ${edge + BEND} Q ${edge} ${start.y} ${edge} ${start.y + BEND} `
        + `V ${findingMiddle - BEND} Q ${edge} ${findingMiddle} ${edge + BEND} ${findingMiddle} `
        + `H ${x(finding.left) - CLEAR}`,
      from: start,
    },
    { name: 'result', path: `M ${join.x} ${join.y} H ${join.x}`, from: join },
  ];
}

useResizeObserver(stage, measure);

onMounted(() => {
  follow(visible.value);
  watch([visible, motion], ([inView]) => follow(inView));
  measure();
});

onBeforeUnmount(() => cancelAnimationFrame(frame));
</script>

<style scoped>
/* Retest's badge in the window's bar: a quiet violet pill. */
.simulating {
  background-color: color-mix(in oklab, var(--color-violet-500) 10%, var(--surface-1));
  box-shadow: inset 0 0 0 1px color-mix(in oklab, var(--color-violet-500) 26%, transparent);
}

/* The finding: violet on a solid ground, so the lines end at its edge rather
   than showing through it. */
.verify-finding {
  background-color: color-mix(in oklab, var(--color-violet-500) 9%, var(--background));
  box-shadow: inset 0 0 0 1px color-mix(in oklab, var(--color-violet-500) 28%, transparent);
}

.dark .verify-finding {
  background-color: color-mix(in oklab, var(--color-violet-400) 12%, var(--background));
  box-shadow: inset 0 0 0 1px color-mix(in oklab, var(--color-violet-400) 30%, transparent);
}

/* Each line draws from where it starts into the finding as the finding
   lands. Undrawn it is also hidden, since a round end would still leave a
   dot where the line starts. With less motion asked for it is simply there. */
.verify-link {
  opacity: 0;
  stroke-dasharray: 1;
  stroke-dashoffset: 1;
}

.verify-link[data-drawn] {
  opacity: 1;
  stroke-dashoffset: 0;
}

@media (prefers-reduced-motion: no-preference) {
  .verify-link[data-drawn] {
    transition:
      opacity 0.15s ease-out,
      stroke-dashoffset 0.6s cubic-bezier(0.25, 1, 0.5, 1);
  }

  .verify-caret {
    animation: verify-blink 1s steps(1) infinite;
  }
}

@keyframes verify-blink {
  50% {
    opacity: 0;
  }
}
</style>
