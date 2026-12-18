<template>
  <!-- The problem Retest answers, shown as a wall of thirty green tests on a
       band from edge to edge. Everything looks fine, then Retest's light
       sweeps across the wall, every test it reaches is looked at again, and
       five turn rose with what Retest found. The count under the words
       follows, and the band's light turns from green to rose. The
       wall loops calmly while it is on screen; with less motion asked for it
       shows the end, still. The wall is always three rows; rows wider than
       the screen run off both edges and fade, so on a phone the middle of
       the wall shows. -->
  <section aria-labelledby="problem-heading" class="pt-24 md:pt-28 lg:pt-36">
    <Reveal class="site-container">
      <span
        class="inline-flex h-8 items-center gap-2 rounded-full border border-border bg-background px-3.5 text-sm
          font-medium text-foreground"
      >
        <span aria-hidden="true" class="size-2 rounded-full bg-mark-pass" />
        The problem
      </span>
      <h2 id="problem-heading" class="display mt-5 max-w-3xl text-balance text-3xl leading-tight text-foreground md:text-5xl">
        Tests can pass without testing anything
      </h2>
      <p class="mt-5 max-w-2xl text-pretty text-lg leading-relaxed text-muted-foreground">
        A coding agent can write a feature and its test in one go, and both can be wrong in the same way. A test can
        check nothing, check the page before the app answers or ignore a failed check, and still pass. The tests pass
        and the bug ships.
      </p>
    </Reveal>

    <Reveal class="mt-12 md:mt-16" :delay="0.08">
      <div ref="band" class="problem-band relative isolate overflow-hidden border-y border-border py-10 md:py-14">
        <div aria-hidden="true" class="problem-light absolute inset-0 -z-10 text-mark-pass" :style="{ opacity: 1 - share }" />
        <div aria-hidden="true" class="problem-light absolute inset-0 -z-10 text-mark-fail" :style="{ opacity: share }" />
        <div aria-hidden="true" class="problem-dots absolute inset-0 -z-10" />

        <p aria-hidden="true" class="site-container display text-3xl leading-none text-foreground tabular-nums sm:text-4xl md:text-6xl">
          <span class="text-mark-pass-text">{{ TESTS.length }}</span>
          passed<template v-if="caught">,
            <span class="text-mark-fail-text"><span :key="caught" class="problem-count inline-block">{{ caught }}</span>
              {{ caught === 1 ? 'proves' : 'prove' }} nothing</span>
          </template>
        </p>
        <p class="sr-only">
          All 30 tests passed in Playwright. Retest finds 5 that prove nothing: {{ SUMMARY }}.
        </p>

        <div ref="wall" aria-hidden="true" class="relative mt-16 md:mt-20">
          <div class="problem-wall grid gap-2 py-3 md:gap-2.5">
            <ul v-for="(row, rowIndex) in ROWS" :key="rowIndex" class="flex min-w-0 justify-center gap-2 md:gap-2.5">
              <li
                v-for="test in row"
                :key="test.name"
                class="problem-chip flex shrink-0 items-center gap-2.5 rounded-xl border bg-card py-2 pr-3.5 pl-2.5 shadow-xs
                  transition-[border-color,box-shadow,opacity] duration-500 motion-reduce:transition-none"
                :class="chipClass(test, test.index)"
                :data-chip="test.index"
              >
                <StatusMark :size="16" :status="test.why && seen(test.index) ? 'failed' : 'passed'" />
                <span class="grid leading-tight">
                  <span class="text-13 font-medium whitespace-nowrap text-foreground">{{ test.name }}</span>
                  <!-- Both lines hold their place, so a chip keeps its width when it is caught. -->
                  <span class="grid text-11 whitespace-nowrap">
                    <span class="col-start-1 row-start-1 text-muted-foreground" :class="test.why && seen(test.index) ? 'invisible' : ''">passed</span>
                    <span
                      v-if="test.why"
                      class="col-start-1 row-start-1 font-medium text-mark-fail-text"
                      :class="seen(test.index) ? '' : 'invisible'"
                    >{{ test.why }}</span>
                  </span>
                </span>
              </li>
            </ul>
          </div>

          <!-- Retest's light: a line with a soft trail behind it, and Retest's mark riding on top. -->
          <div
            class="pointer-events-none absolute -inset-y-3 transition-opacity duration-300 motion-reduce:hidden"
            :class="beam.on ? 'opacity-100' : 'opacity-0'"
            :style="{ left: `${beam.left}%` }"
          >
            <div class="problem-trail absolute inset-y-0 right-0 w-32" />
            <div class="problem-core absolute inset-y-0 -left-px w-0.5 rounded-full bg-foreground" />
            <span
              class="absolute bottom-full left-0 mb-2 inline-flex -translate-x-1/2 items-center gap-1.5 rounded-full border
                border-border bg-card py-1 pr-3 pl-1.5 text-13 font-medium whitespace-nowrap text-foreground shadow-md"
            >
              <RehearsalLogo class="size-4.5" />
              Retest
            </span>
          </div>
        </div>
      </div>
    </Reveal>
  </section>
</template>

<script setup lang="ts">
/** A test on the wall, and what Retest found when its pass proves nothing. */
type Test = { name: string; why?: string };

// Three rows of ten. Each fake stands near the middle of its row or apart
// from the others, so a phone, which shows only the middle, still sees some.
const TESTS: Test[] = [
  { name: 'signs in' },
  { name: 'saves a task', why: 'missed a failed save' },
  { name: 'opens the menu' },
  { name: 'shows the price' },
  { name: 'signs out' },
  { name: 'pays for an order', why: 'checked nothing' },
  { name: 'searches for shoes' },
  { name: 'sorts by date' },
  { name: 'edits a profile' },
  { name: 'invites a friend' },

  { name: 'books a table' },
  { name: 'loads more items' },
  { name: 'picks a date' },
  { name: 'marks a task done' },
  { name: 'uploads a photo', why: 'ignored a failed check' },
  { name: 'likes a post' },
  { name: 'resets a password' },
  { name: 'changes the language' },
  { name: 'sends a message', why: 'checked too early' },
  { name: 'empties the cart' },

  { name: 'leaves a review' },
  { name: 'plays a video' },
  { name: 'deletes a task' },
  { name: 'applies a coupon' },
  { name: 'follows a link' },
  { name: 'shares a list' },
  { name: 'switches to dark mode' },
  { name: 'adds to cart', why: 'missed a skipped click' },
  { name: 'fills in the address' },
  { name: 'saves a draft' },
];

const ROWS = [0, 1, 2].map(row => TESTS.slice(row * 10, row * 10 + 10).map((test, place) => ({ ...test, index: row * 10 + place })));

const SUMMARY = TESTS.filter(test => test.why).map(test => `${test.name} ${test.why}`).join('; ');
const FAKES = TESTS.filter(test => test.why).length;

/** One loop: calm and green, the sweep across the wall, then the end held long enough to read. */
const DURATION = 13000;
const SWEEP = { from: 1600, to: 7600 };
/** The passes that held fade back a little once the sweep is over, so the five stand out. */
const SETTLE = 8000;
/** How long a chip stays lit after the light reaches it. */
const LOOK = 450;
/** The light starts a little before the wall and ends a little after it. */
const OVERSHOOT = 0.04;

const band = useTemplateRef<HTMLElement>('band');
const wall = useTemplateRef<HTMLElement>('wall');
const reducedMotion = usePreferredReducedMotion();
const { time, ended, replay } = useDemoClock({ duration: DURATION, target: band, threshold: 0.3 });

watch(ended, (isEnded) => {
  if (isEnded && reducedMotion.value !== 'reduce') replay();
});

// Where each chip's middle sits across the band, 0 at its left and 1 at its
// right, read from the page so the light reaches each chip as it passes it
// at any width. Chips past an edge fall outside 0 to 1. Until the page is
// measured the wall's order stands in.
const across = ref(TESTS.map((_, index) => index / TESTS.length));

function measure() {
  const element = wall.value;
  if (!element || element.clientWidth === 0) return;
  const box = element.getBoundingClientRect();
  const next = [...across.value];
  for (const chip of element.querySelectorAll<HTMLElement>('[data-chip]')) {
    const rect = chip.getBoundingClientRect();
    next[Number(chip.dataset.chip)] = (rect.left + rect.width / 2 - box.left) / box.width;
  }
  across.value = next;
}

useResizeObserver(wall, measure);
onMounted(measure);

function seenAt(index: number): number {
  // A chip past an edge is looked at when the light enters or leaves the band.
  const share = Math.min(1, Math.max(0, ((across.value[index] ?? 0) + OVERSHOOT) / (1 + 2 * OVERSHOOT)));
  return SWEEP.from + share * (SWEEP.to - SWEEP.from);
}

function seen(index: number): boolean {
  return time.value >= seenAt(index);
}

const caught = computed(() => TESTS.filter((test, index) => test.why && seen(index)).length);
const share = computed(() => caught.value / FAKES);

const beam = computed(() => {
  const progress = (time.value - SWEEP.from) / (SWEEP.to - SWEEP.from);
  return { left: (progress * (1 + 2 * OVERSHOOT) - OVERSHOOT) * 100, on: progress > -0.02 && progress < 1.02 };
});

function chipClass(test: Test, index: number): string {
  const at = seenAt(index);
  if (test.why && time.value >= at) {
    return 'problem-caught relative z-10 border-mark-fail ring-4 ring-mark-fail/15 shadow-lg shadow-mark-fail/15';
  }
  if (time.value >= at && time.value < at + LOOK) {
    return 'border-foreground/35 ring-4 ring-foreground/8';
  }
  return time.value >= SETTLE ? 'border-border opacity-50' : 'border-border';
}
</script>

<style scoped>
.problem-band {
  background: linear-gradient(to bottom, var(--surface-1), var(--surface-2));
}

/* At night a hairline of light runs along the top edge, as on the chapter stages. */
.dark .problem-band {
  background: var(--surface-1);
  box-shadow: inset 0 1px 0 color-mix(in oklch, var(--foreground) 7%, transparent);
}

/* The band's light, from the top: green while every test passes, rose as
   the fakes are caught. */
.problem-light {
  background: radial-gradient(70% 80% at 50% 0%, color-mix(in oklch, currentColor 14%, transparent), transparent);
  transition: opacity 700ms ease-out;
}

.dark .problem-light {
  background: radial-gradient(70% 80% at 50% 0%, color-mix(in oklch, currentColor 18%, transparent), transparent);
}

/* The site's dots, gone before the band's ends. */
.problem-dots {
  --dot: color-mix(in oklch, var(--foreground) 16%, transparent);
  background-image: radial-gradient(circle, var(--dot) 0.75px, transparent 1.1px);
  background-position: center;
  background-size: 20px 20px;
  mask-image: radial-gradient(ellipse 70% 90% at 50% 45%, black 30%, transparent);
}

/* Retest's light is the page's own ink, as Retest's mark is. */
.problem-trail {
  background: linear-gradient(to right, transparent, color-mix(in oklch, var(--foreground) 10%, transparent));
  mask-image: linear-gradient(to bottom, transparent, black 20%, black 80%, transparent);
}

.problem-core {
  box-shadow: 0 0 14px 1px color-mix(in oklch, var(--foreground) 35%, transparent);
}

/* Rows wider than the band run off both edges and fade there. */
.problem-wall {
  mask-image: linear-gradient(to right, transparent, black 3rem, black calc(100% - 3rem), transparent);
}

@media (prefers-reduced-motion: no-preference) {
  .problem-caught {
    animation: problem-catch 520ms cubic-bezier(0.34, 1.56, 0.64, 1);
  }

  .problem-count {
    animation: problem-count 360ms cubic-bezier(0.22, 1, 0.36, 1);
  }
}

@keyframes problem-catch {
  40% {
    transform: scale(1.1) rotate(-2deg);
  }

  to {
    transform: none;
  }
}

@keyframes problem-count {
  from {
    opacity: 0;
    transform: translateY(0.3em);
  }

  to {
    opacity: 1;
    transform: none;
  }
}
</style>
