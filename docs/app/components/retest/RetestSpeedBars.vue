<template>
  <!-- The benchmark's numbers drawn to scale: one test, launch to exit, large,
       then the two twenty-test runs as bars as long as their times. Each bar
       fills once when it is seen, the first and then the second, each over a
       time in proportion to its own, so the picture never shows progress the
       run did not make. A reader who asked for less motion sees them full.
       The picture takes the width its caller gives it. -->
  <div ref="root" class="w-full">
    <p class="display flex items-baseline gap-2 text-foreground">
      <span class="text-7xl tabular-nums md:text-8xl">{{ one.value }}</span>
      <span class="text-3xl text-muted-foreground md:text-4xl">{{ one.unit }}</span>
    </p>
    <ul class="mt-8 flex flex-col gap-5 md:mt-10">
      <li
        v-for="(row, index) in ROWS"
        :key="row.label"
      >
        <div class="flex items-baseline justify-between gap-3 text-sm">
          <span class="truncate text-foreground">{{ row.label }}</span>
          <span class="shrink-0 tabular-nums">
            <span class="text-muted-foreground">20 tests</span>
            <span class="ml-2 font-medium text-foreground">{{ row.time }}</span>
          </span>
        </div>
        <div class="mt-2.5 h-2 rounded-full bg-border">
          <div
            class="h-full origin-left rounded-full bg-foreground"
            :style="{ width: `${(row.ms / LONGEST) * 100}%`, transform: `scaleX(${filled(index)})` }"
          />
        </div>
      </li>
    </ul>
  </div>
</template>

<script setup lang="ts">
/** A measured time as the speed record writes it, its number and its unit apart. */
function parts(text: string): { value: string; unit: string } {
  const [value = '', unit = 's'] = text.split(' ');
  return { value, unit };
}

const one = parts(RETEST_SPEED.oneTest);

const ROWS = [
  { label: 'App answers at once', time: RETEST_SPEED.twentyTests, ms: durationMs(RETEST_SPEED.twentyTests) },
  { label: 'App waits for its API', time: RETEST_SPEED.twentyTestsWaiting, ms: durationMs(RETEST_SPEED.twentyTestsWaiting) },
];

const LONGEST = Math.max(...ROWS.map(row => row.ms));

/** A tenth of real time: each bar takes as long to fill as its run took, scaled down. */
const PACE = 0.1;
const PAUSE_MS = 200;

// When each bar starts and how long it fills, one after the other.
const SPANS = ROWS.reduce<{ from: number; length: number }[]>((spans, row) => {
  const previous = spans[spans.length - 1];
  const from = previous === undefined ? 0 : previous.from + previous.length + PAUSE_MS;
  return [...spans, { from, length: row.ms * PACE }];
}, []);

const LAST = SPANS[SPANS.length - 1];
const DURATION = LAST === undefined ? 0 : LAST.from + LAST.length;

const root = useTemplateRef<HTMLDivElement>('root');
const { time } = useDemoClock({ duration: DURATION, target: root, threshold: 0.6 });

// The share of a bar filled at this moment of the demo clock, rising evenly as
// a run's time passes; the clock draws the end at once for less motion.
function filled(index: number): number {
  const span = SPANS[index];
  if (span === undefined || span.length <= 0) return 1;
  return Math.min(1, Math.max(0, (time.value - span.from) / span.length));
}
</script>
