<template>
  <!-- The Verify card's picture: three meters, one bar for each of twelve
       tests, and under them Retest's verdict for two of the tests, with the
       rest of the list running off the card. The test that missed the failed
       save is the last bar of each meter, and the marker under it glows softly
       while the grid is on screen. -->
  <div aria-hidden="true" class="flex flex-1 flex-col pt-5 pl-5 sm:pt-6 sm:pl-7">
    <div class="grid grid-cols-3 gap-2 pr-5 sm:gap-3 sm:pr-7">
      <div
        v-for="meter in METERS"
        :key="meter.label"
        class="rounded-xl border border-border bg-card/90 p-2.5 shadow-sm shadow-foreground/5 sm:p-3.5"
      >
        <!-- On a phone a long label takes two lines, and every meter keeps
             room for two, so the bars stay level. -->
        <div class="flex min-h-[2.5em] items-start justify-between gap-1 text-13 leading-tight sm:min-h-0 sm:items-baseline sm:text-sm">
          <span class="min-w-0 text-foreground sm:truncate">{{ meter.label }}</span>
          <span class="font-semibold tabular-nums" :class="meter.ink">{{ meter.count }}</span>
        </div>
        <div class="mt-3 grid h-9 grid-cols-12 gap-0.5 sm:h-10 sm:gap-0.75">
          <span
            v-for="test in 12"
            :key="test"
            class="rounded-xs"
            :class="test > meter.from && test <= meter.from + meter.count ? meter.fill : 'bg-foreground/8'"
          />
        </div>
        <div class="mt-1 grid h-1.5 grid-cols-12 gap-0.5 sm:gap-0.75">
          <svg
            v-if="meter.marked"
            class="feature-missed col-start-12 justify-self-center text-mark-fail"
            fill="currentColor"
            height="6"
            viewBox="0 0 8 6"
            width="8"
          >
            <path d="M4 0 8 6H0z" />
          </svg>
        </div>
      </div>
    </div>

    <div class="mt-5 flex flex-1 flex-col rounded-tl-xl border-t border-l border-border bg-card shadow-lg shadow-foreground/5 sm:mt-6">
      <div class="flex items-center gap-2 border-b border-border px-4 py-3 text-13 text-muted-foreground sm:px-5">
        <RehearsalLogo class="size-4" />
        <span class="font-medium text-foreground">Retest</span>
        <span class="truncate font-mono text-xs">npx retest verify</span>
      </div>
      <ul class="divide-y divide-border">
        <li
          v-for="row in ROWS"
          :key="row.name"
          class="grid grid-cols-[auto_1fr] items-start gap-x-3 px-4 py-3 sm:px-5"
        >
          <StatusMark class="mt-0.5" :size="16" :status="row.status" />
          <div class="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5">
            <span class="text-sm text-foreground">{{ row.name }}</span>
            <span class="text-13" :class="row.ink">{{ row.note }}</span>
          </div>
        </li>
      </ul>
      <div class="relative min-h-10 flex-1 border-t border-border">
        <ul class="feature-more absolute inset-0 divide-y divide-border overflow-hidden">
          <li v-for="width in MORE" :key="width" class="flex items-center gap-3 px-4 py-3.5 sm:px-5">
            <StatusMark class="opacity-40" :size="16" status="passed" />
            <span class="h-2 rounded-full bg-foreground/8" :style="{ width }" />
          </li>
        </ul>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import type { SiteStatus } from '~/components/site/StatusMark.vue';

// Twelve tests: all of them in the first meter, the eleven real passes in the
// second, and the last one, which still passed with a failed save, in the third.
const METERS = [
  { label: 'Tests', count: 12, from: 0, marked: false, ink: 'text-violet-600 dark:text-violet-400', fill: 'bg-violet-500 dark:bg-violet-400' },
  { label: 'Real pass', count: 11, from: 0, marked: true, ink: 'text-mark-pass-text', fill: 'bg-mark-pass' },
  { label: 'Proves nothing', count: 1, from: 11, marked: true, ink: 'text-mark-fail-text', fill: 'bg-mark-fail' },
];

const ROWS: { name: string; note: string; status: SiteStatus; ink: string }[] = [
  { name: 'saves a task', note: 'real pass', status: 'passed', ink: 'text-mark-pass-text' },
  { name: 'deletes a task', note: 'still passed when the save failed', status: 'failed', ink: 'text-mark-fail-text' },
];

/** The other tests, as quiet lines of different lengths. */
const MORE = ['34%', '22%', '41%', '28%', '36%', '25%', '31%', '20%'];
</script>

<style scoped>
/* The rest of the list takes only the room the card has left, so it never
   makes the card taller, and fades out before the card's edge. */
.feature-more {
  mask-image: linear-gradient(to bottom, black, transparent 90%);
}

/* A soft glow on the missed test's marker, only while the grid is on screen
   (`data-playing`, set by RetestFeatureGrid.vue) and never for a reader who
   asked for less motion. */
@media (prefers-reduced-motion: no-preference) {
  [data-playing] .feature-missed {
    animation: feature-missed-glow 2.4s ease-in-out infinite;
  }
}

@keyframes feature-missed-glow {
  50% {
    opacity: 0.35;
    transform: translateY(1px);
  }
}
</style>
