<template>
  <span class="inline-flex shrink-0" :class="COLOUR[status]">
    <!-- Still going: a solid dot held still with a thin arc turning round it. -->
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

    <!-- A verdict: the shape takes the colour and the glyph inside it is cut in
         the card's own ink. -->
    <svg
      v-else-if="shape"
      aria-hidden="true"
      :class="SIZES[size]"
      fill="none"
      viewBox="0 0 24 24"
      xmlns="http://www.w3.org/2000/svg"
    >
      <circle v-if="shape.round" cx="12" cy="12" fill="currentColor" r="10" />
      <path v-else :d="shape.shell" fill="currentColor" />
      <path
        v-for="mark in shape.marks"
        :key="mark"
        :class="INK[status]"
        :d="mark"
        fill="none"
        stroke-linecap="round"
        stroke-linejoin="round"
        stroke-width="2.5"
      />
    </svg>

    <!-- No run at all: a hollow outline at the filled marks' own weight. -->
    <CircleDashedIcon v-else aria-hidden="true" :class="SIZES[size]" :strokeWidth="2.5" />
  </span>
</template>

<script setup lang="ts">
import { CircleDashedIcon } from '@lucide/vue';

// The product's status mark (apps/web `StatusMark.vue` and `status-marks.ts`):
// one shape and one colour per status, so a verdict on this page is the verdict
// the product draws. The path data is lucide's own.

export type SiteStatus
  = 'passed' | 'failed' | 'blocked' | 'needs_update' | 'could_not_run' | 'running' | 'never';

const props = withDefaults(defineProps<{
  status: SiteStatus;
  /** 20 in a row, 16 on a pill, 14 in a badge. */
  size?: 20 | 16 | 14;
}>(), { size: 20 });

const SIZES = { 20: 'size-5', 16: 'size-4', 14: 'size-3.5' } as const;

const COLOUR: Record<SiteStatus, string> = {
  passed: 'text-mark-pass',
  failed: 'text-mark-fail',
  blocked: 'text-mark-block',
  needs_update: 'text-mark-block',
  could_not_run: 'text-mark-block',
  running: 'text-mark-run',
  never: 'text-muted-foreground',
};

const INK: Record<SiteStatus, string> = {
  passed: 'stroke-mark-pass-ink',
  failed: 'stroke-mark-fail-ink',
  blocked: 'stroke-mark-block-ink',
  needs_update: 'stroke-mark-block-ink',
  could_not_run: 'stroke-mark-block-ink',
  running: '',
  never: '',
};

// Blocked keeps the octagon and could not run the triangle, so the three amber
// states stay apart with the colour taken away.
const SHAPES = {
  passed: { round: true, shell: '', marks: ['m16 9-5.5 5.5L8 12'] },
  failed: { round: true, shell: '', marks: ['m15 9-6 6', 'm9 9 6 6'] },
  blocked: {
    round: false,
    shell: 'M2.586 16.726A2 2 0 0 1 2 15.312V8.688a2 2 0 0 1 .586-1.414l4.688-4.688A2 2 0 0 1 8.688 2h6.624a2 2 0 0 1 1.414.586l4.688 4.688A2 2 0 0 1 22 8.688v6.624a2 2 0 0 1-.586 1.414l-4.688 4.688a2 2 0 0 1-1.414.586H8.688a2 2 0 0 1-1.414-.586z',
    marks: ['M8 12h8'],
  },
  could_not_run: {
    round: false,
    shell: 'm21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3',
    marks: ['M12 9v4', 'M12 17h.01'],
  },
} as const;

const shape = computed(() => {
  const key = props.status === 'needs_update' ? 'blocked' : props.status;
  return key in SHAPES ? SHAPES[key as keyof typeof SHAPES] : null;
});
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
