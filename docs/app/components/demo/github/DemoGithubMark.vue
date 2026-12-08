<template>
  <span class="inline-flex shrink-0" :class="COLOUR[status]">
    <!-- Running: a solid dot held still with a thin arc turning round it. -->
    <svg
      v-if="status === 'running'"
      aria-hidden="true"
      :class="SIZES[size]"
      fill="none"
      viewBox="0 0 24 24"
      xmlns="http://www.w3.org/2000/svg"
    >
      <circle cx="12" cy="12" fill="currentColor" r="4.8" />
      <circle
        class="mark-run-arc"
        cx="12"
        cy="12"
        r="9"
        stroke="currentColor"
        stroke-dasharray="18.85 56.55"
        stroke-linecap="round"
        stroke-width="1.8"
      />
    </svg>

    <!-- A verdict: the circle takes the colour and the glyph inside is cut in
         the card's own ink. -->
    <svg
      v-else-if="glyph"
      aria-hidden="true"
      :class="SIZES[size]"
      fill="none"
      viewBox="0 0 24 24"
      xmlns="http://www.w3.org/2000/svg"
    >
      <circle cx="12" cy="12" fill="currentColor" r="10" />
      <path
        v-for="mark in glyph"
        :key="mark"
        :class="INK[status]"
        :d="mark"
        fill="none"
        stroke-linecap="round"
        stroke-linejoin="round"
        stroke-width="2.5"
      />
    </svg>

    <!-- No verdict yet: a hollow outline at the filled marks' own weight. -->
    <CircleIcon v-else aria-hidden="true" :class="SIZES[size]" :strokeWidth="2.5" />
  </span>
</template>

<script setup lang="ts">
import type { DemoGithubStatus } from '~/utils/demo-github';

import { CircleIcon } from '@lucide/vue';

// The product's status mark (apps/web `StatusMark.vue` and `status-marks.ts`),
// drawn with the states this demonstration holds. The path data is lucide's
// own, so a filled mark here and the outline icon beside it are one drawing.

const props = withDefaults(defineProps<{
  status: DemoGithubStatus;
  /** 20 in a row, 16 on a pill, 14 in a badge. */
  size?: 20 | 16 | 14;
}>(), { size: 20 });

const SIZES = { 20: 'size-5', 16: 'size-4', 14: 'size-3.5' } as const;

const COLOUR: Record<DemoGithubStatus, string> = {
  passed: 'text-mark-pass',
  failed: 'text-mark-fail',
  running: 'text-mark-run',
  queued: 'text-muted-foreground',
};

const INK: Record<DemoGithubStatus, string> = {
  passed: 'stroke-mark-pass-ink',
  failed: 'stroke-mark-fail-ink',
  running: '',
  queued: '',
};

const GLYPHS: Partial<Record<DemoGithubStatus, string[]>> = {
  passed: ['m16 9-5.5 5.5L8 12'],
  failed: ['m15 9-6 6', 'm9 9 6 6'],
};

const glyph = computed(() => GLYPHS[props.status] ?? null);
</script>

<style scoped>
/* A loop with no beginning and no end, so two keyframes and nothing else. */
@keyframes mark-run-turn {
  to {
    transform: rotate(360deg);
  }
}

.mark-run-arc {
  transform-origin: 50% 50%;
  animation: mark-run-turn 1.2s linear infinite;
}

@media (prefers-reduced-motion: reduce) {
  .mark-run-arc {
    animation: none;
    stroke-dasharray: none;
    opacity: 0.35;
  }
}
</style>
