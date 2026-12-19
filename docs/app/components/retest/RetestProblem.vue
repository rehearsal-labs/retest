<template>
  <!-- The problem Retest answers, shown as a wall of thirty green tests on one
       lit card of the same family as the cards above it: rounded, a thin rim
       brightest along the top, and a soft light rising from behind the wall.
       The card's light is the wall's verdict. It starts green, Retest's
       light sweeps across the wall, every test it reaches is looked at
       again, and five turn rose with what Retest found. The count above the
       wall follows, and the card's light, its rim and the glow under it
       turn from green to rose together. Each test is a small panel with its
       own rim; the five Retest caught are tinted the way the verification
       card tints its failed step, with nothing glowing round them. One of
       the five, "adds an item to the cart", is the test the example below
       takes through Retest. The wall loops calmly while it is on screen;
       with less motion asked for it shows the end, still. The wall is
       always three rows; rows wider than the card run off both its edges
       and fade, so on a phone the middle of the wall shows. -->
  <section aria-labelledby="problem-heading" class="pt-24 md:pt-28 lg:pt-36">
    <Reveal class="site-container flex flex-col items-center text-center">
      <span
        class="inline-flex h-8 items-center gap-2 rounded-full border border-border bg-background px-3.5 text-sm
          font-medium text-foreground"
      >
        <span aria-hidden="true" class="size-2 rounded-full bg-mark-pass" />
        The problem
      </span>
      <h2 id="problem-heading" class="display mt-4 max-w-4xl text-balance text-3xl leading-tight text-foreground md:text-5xl">
        A passing test can still miss a bug.
      </h2>
      <p class="mt-3 max-w-2xl text-pretty text-lg leading-relaxed text-muted-foreground">
        Tests can verify individual steps without fully checking the expected behaviour. When that behaviour changes,
        the tests may continue to pass.
      </p>
    </Reveal>

    <Reveal class="site-container mt-8 md:mt-10" :delay="0.08">
      <div
        ref="card"
        class="problem-card relative isolate overflow-hidden rounded-3xl pt-7 pb-6 md:pt-9 md:pb-8"
        :style="{ '--caught': `${share * 100}%` }"
      >
        <div aria-hidden="true" class="problem-light pointer-events-none absolute inset-0 -z-10" />

        <!-- The number never fades or moves aside, so the count reads whole
             at every moment of the sweep. Before Retest finds anything, the
             second half holds its place unseen, so the centred line keeps its
             width and its wrap and only fills in as the count rises. -->
        <p aria-hidden="true" class="display px-6 text-center text-3xl leading-none text-foreground tabular-nums sm:text-4xl md:px-9 md:text-5xl">
          <span class="text-mark-pass-text">{{ TESTS.length }}</span>
          passed<span :class="caught ? '' : 'invisible'">,
            <span class="text-mark-fail-text"><span :key="caught" class="problem-count inline-block">{{ caught || FAKES }}</span>
              {{ caught === 1 ? 'needs' : 'need' }} attention</span></span>
        </p>
        <p class="sr-only">
          All 30 tests passed in Playwright. Retest flags 5 tests that need attention: {{ SUMMARY }}.
        </p>

        <div ref="wall" aria-hidden="true" class="relative mt-13 md:mt-14">
          <div class="problem-wall grid gap-2 py-1 md:gap-2.5">
            <ul v-for="(row, rowIndex) in ROWS" :key="rowIndex" class="flex min-w-0 justify-center gap-2 md:gap-2.5">
              <li
                v-for="test in row"
                :key="test.name"
                class="problem-chip flex shrink-0 items-center gap-2.5 rounded-xl py-2 pr-3.5 pl-2.5
                  transition-[background-color,box-shadow,opacity] duration-500 motion-reduce:transition-none"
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

          <!-- Retest's light: a soft wash trailing a fine edge of light, and
               Retest's mark riding on top of the edge. -->
          <div
            class="pointer-events-none absolute -inset-y-1.5 transition-opacity duration-300 motion-reduce:hidden"
            :class="beam.on ? 'opacity-100' : 'opacity-0'"
            :style="{ left: `${beam.left}%` }"
          >
            <div class="problem-sweep absolute inset-y-0 right-0 w-40 md:w-56" />
            <div class="problem-edge absolute inset-y-0 -left-px w-px" />
            <span
              class="problem-pill absolute bottom-full left-0 mb-2 inline-flex h-7 -translate-x-1/2 items-center gap-1.5
                rounded-full pr-3 pl-1.5 text-13 font-medium whitespace-nowrap text-foreground"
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
/** A test on the wall, and what Retest found when its pass missed a failure. */
type Test = { name: string; why?: string };

// Three rows of ten. Each fake stands near the middle of its row or apart
// from the others, so a phone, which shows only the middle, still sees some.
// "adds an item to the cart" is the test the example below follows.
const TESTS: Test[] = [
  { name: 'signs in' },
  { name: 'saves a task', why: 'missed request failure' },
  { name: 'opens the menu' },
  { name: 'shows the price' },
  { name: 'signs out' },
  { name: 'pays for an order', why: 'missing assertion' },
  { name: 'searches for shoes' },
  { name: 'sorts by date' },
  { name: 'edits a profile' },
  { name: 'invites a friend' },

  { name: 'books a table' },
  { name: 'loads more items' },
  { name: 'picks a date' },
  { name: 'marks a task done' },
  { name: 'uploads a photo', why: 'ignored assertion failure' },
  { name: 'likes a post' },
  { name: 'resets a password' },
  { name: 'changes the language' },
  { name: 'sends a message', why: 'premature assertion' },
  { name: 'empties the cart' },

  { name: 'leaves a review' },
  { name: 'plays a video' },
  { name: 'deletes a task' },
  { name: 'applies a coupon' },
  { name: 'follows a link' },
  { name: 'adds an item to the cart', why: 'missed a skipped click' },
  { name: 'shares a list' },
  { name: 'switches to dark mode' },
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

const card = useTemplateRef<HTMLElement>('card');
const wall = useTemplateRef<HTMLElement>('wall');
const reducedMotion = usePreferredReducedMotion();
const { time, ended, replay } = useDemoClock({ duration: DURATION, target: card, threshold: 0.3 });

watch(ended, (isEnded) => {
  if (isEnded && reducedMotion.value !== 'reduce') replay();
});

// Where each chip's middle sits across the card, 0 at its left and 1 at its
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
  // A chip past an edge is looked at when the light enters or leaves the card.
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
  if (test.why && time.value >= at) return 'problem-caught relative z-10';
  if (time.value >= at && time.value < at + LOOK) return 'problem-lit';
  return time.value >= SETTLE ? 'opacity-50' : '';
}
</script>

<style scoped>
/* The card carries the wall's verdict as its text colour only so its own
   layers can light themselves with it: green while every test passes, mixed
   a fifth further towards rose with each failure Retest catches. The words
   and the wall are set back to the page's colours in the template.

   By day the card is white, a breath of grey at the top, as the cards above
   it are, and its light spills faintly onto the page under it. */
.problem-card {
  --pass: var(--color-emerald-500);
  --fail: var(--color-rose-500);
  color: color-mix(in oklab, var(--fail) var(--caught), var(--pass));
  background: linear-gradient(to bottom, var(--surface-1), var(--card) 45%);
  box-shadow:
    0 1px 2px rgb(0 0 0 / 0.04),
    0 14px 28px -24px color-mix(in oklab, currentColor 45%, transparent);
}

/* At night the card sits a step above the page and deepens towards its foot,
   where the wall's light is strongest. */
.dark .problem-card {
  --pass: var(--color-emerald-400);
  --fail: var(--color-rose-400);
  background: linear-gradient(to bottom, oklch(0.17 0 0), oklch(0.135 0 0));
  box-shadow: 0 18px 36px -30px color-mix(in oklab, currentColor 45%, transparent);
}

@media (prefers-reduced-motion: no-preference) {
  .problem-card {
    transition: color 900ms cubic-bezier(0.25, 1, 0.5, 1);
  }
}

/* The rim, as on the cards above: a quiet hairline all round, brightest along
   the top and taking the verdict's colour along the bottom, under the wall.
   Drawn as a ring so it follows the corners. */
.problem-card::after {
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

.dark .problem-card::after {
  background:
    radial-gradient(60% 55% at 50% 100%, color-mix(in oklab, currentColor 60%, transparent), transparent),
    linear-gradient(
      to bottom,
      color-mix(in oklch, var(--foreground) 16%, transparent),
      color-mix(in oklch, var(--foreground) 7%, transparent) 45%
    );
}

/* The verdict's colour, pooled behind the wall and rising softly to the
   count, where it is all but gone. */
.problem-light {
  background:
    radial-gradient(70% 70% at 50% 78%, color-mix(in oklab, currentColor 13%, transparent), transparent),
    linear-gradient(to top, color-mix(in oklab, currentColor 5%, transparent), transparent 75%);
}

.dark .problem-light {
  background:
    radial-gradient(70% 70% at 50% 78%, color-mix(in oklab, currentColor 19%, transparent), transparent),
    linear-gradient(to top, color-mix(in oklab, currentColor 7%, transparent), transparent 75%);
}

/* Each test, and Retest's mark on its light, is a small panel of the same
   family: its own surface, a hairline rim, and by night a fine catch of light
   along its top edge. The rim is a variable so a test lit by Retest, or caught
   by it, changes only its rim's colour and its surface. */
.problem-chip,
.problem-pill {
  --rim: var(--border);
  background-color: var(--card);
  box-shadow:
    inset 0 0 0 1px var(--rim),
    0 1px 2px rgb(0 0 0 / 0.05);
}

.dark .problem-chip,
.dark .problem-pill {
  --rim: color-mix(in oklch, var(--foreground) 8%, transparent);
  background-color: oklch(0.19 0 0);
  background-image: linear-gradient(to bottom, color-mix(in oklch, var(--foreground) 3%, transparent), transparent 60%);
  box-shadow:
    inset 0 1px 0 color-mix(in oklch, var(--foreground) 6%, transparent),
    inset 0 0 0 1px var(--rim),
    0 8px 16px -12px rgb(0 0 0 / 0.9);
}

/* The test Retest's light is passing over: its rim brightens and its surface
   lifts a step, with no glow round it. */
.problem-chip.problem-lit {
  --rim: color-mix(in oklch, var(--foreground) 28%, transparent);
  background-color: var(--surface-1);
}

.dark .problem-chip.problem-lit {
  --rim: color-mix(in oklch, var(--foreground) 30%, transparent);
  background-color: oklch(0.235 0 0);
}

/* A test Retest caught is tinted rose through, as the verification card tints
   its failed step, and its rim takes the colour. */
.problem-chip.problem-caught {
  --rim: color-mix(in oklab, var(--mark-fail) 45%, transparent);
  background-color: color-mix(in oklab, var(--mark-fail) 7%, var(--card));
}

.dark .problem-chip.problem-caught {
  --rim: color-mix(in oklab, var(--mark-fail) 50%, transparent);
  background-color: color-mix(in oklab, var(--mark-fail) 13%, oklch(0.17 0 0));
}

/* Retest's light is the page's own ink, as Retest's mark is: a soft wash
   behind a fine edge, both fading out above and below the wall. */
.problem-sweep {
  background: linear-gradient(to right, transparent, color-mix(in oklch, var(--foreground) 6%, transparent));
  mask-image: linear-gradient(to bottom, transparent, black 25%, black 75%, transparent);
}

.dark .problem-sweep {
  background: linear-gradient(to right, transparent, color-mix(in oklch, var(--foreground) 11%, transparent));
}

.problem-edge {
  background: linear-gradient(
    to bottom,
    transparent,
    color-mix(in oklch, var(--foreground) 45%, transparent) 20%,
    color-mix(in oklch, var(--foreground) 45%, transparent) 80%,
    transparent
  );
}

.dark .problem-edge {
  background: linear-gradient(
    to bottom,
    transparent,
    color-mix(in oklch, var(--foreground) 60%, transparent) 20%,
    color-mix(in oklch, var(--foreground) 60%, transparent) 80%,
    transparent
  );
}

/* Rows wider than the card run off both its edges and fade there, over a
   shorter run on a phone, where the card is narrow. */
.problem-wall {
  --fade: 1.75rem;
  mask-image: linear-gradient(to right, transparent, black var(--fade), black calc(100% - var(--fade)), transparent);
}

@media (width >= 48rem) {
  .problem-wall {
    --fade: 3rem;
  }
}

@media (prefers-reduced-motion: no-preference) {
  .problem-caught {
    animation: problem-catch 520ms cubic-bezier(0.34, 1.56, 0.64, 1);
  }

  .problem-count {
    animation: problem-count 420ms cubic-bezier(0.22, 1, 0.36, 1);
  }
}

@keyframes problem-catch {
  40% {
    transform: scale(1.06);
  }

  to {
    transform: none;
  }
}

/* A new count lands with a small press from slightly larger: fully drawn and
   in its own place from the first frame, so it never reads as faded. */
@keyframes problem-count {
  from {
    transform: scale(1.12);
  }

  to {
    transform: none;
  }
}
</style>
