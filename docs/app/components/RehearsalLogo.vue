<template>
  <span
    class="relative inline-block align-middle leading-none"
    :style="{ aspectRatio }"
  >
    <svg
      aria-hidden="true"
      class="absolute inset-0 size-full"
      fill="none"
      :viewBox="viewBox"
      xmlns="http://www.w3.org/2000/svg"
    >
      <defs>
        <linearGradient :id="`${id}-sheen`" x1="0" x2="0" y1="0" y2="1">
          <stop offset="0" stop-color="#ffffff" stop-opacity="0.07" />
          <stop offset="0.55" stop-color="#ffffff" stop-opacity="0" />
        </linearGradient>
        <linearGradient :id="`${id}-rim`" x1="0" x2="0" y1="0" y2="1">
          <stop offset="0" stop-color="#ffffff" stop-opacity="0.42" />
          <stop offset="0.35" stop-color="#ffffff" stop-opacity="0.10" />
          <stop offset="1" stop-color="#ffffff" stop-opacity="0.06" />
        </linearGradient>
        <clipPath :id="`${id}-plate`">
          <path :d="SQUIRCLE" />
        </clipPath>
        <!-- The cursor is lit from the top: white at the tip, cool silver at the tail. -->
        <linearGradient :id="`${id}-cursor`" x1="0" x2="0.35" y1="0" y2="1">
          <stop
            v-for="stop in FLAT_CURSOR_STOPS"
            :key="stop.offset"
            :offset="stop.offset"
            :stop-color="stop.color"
          />
        </linearGradient>
      </defs>
      <g :opacity="pieces.plate">
        <path :d="SQUIRCLE" :fill="MARK_PLATE_COLOR" />
        <path :d="SQUIRCLE" :fill="`url(#${id}-sheen)`" />
        <path
          :clip-path="`url(#${id}-plate)`"
          :d="SQUIRCLE"
          fill="none"
          :stroke="`url(#${id}-rim)`"
          stroke-width="1.25"
          vector-effect="non-scaling-stroke"
        />
      </g>
      <g :opacity="pieces.trail">
        <rect
          fill="#ffffff"
          :fill-opacity="TRAIL_A.alpha"
          :height="TRAIL_A.h"
          :rx="TRAIL_A.rx"
          :transform="`rotate(${TRAIL_A.deg} ${TRAIL_A.x} ${TRAIL_A.y})`"
          :width="TRAIL_A.w"
          :x="TRAIL_A.x"
          :y="TRAIL_A.y"
        />
        <rect
          fill="#ffffff"
          :fill-opacity="TRAIL_B.alpha"
          :height="TRAIL_B.h"
          :rx="TRAIL_B.rx"
          :transform="`matrix(${TRAIL_B.m.join(' ')})`"
          :width="TRAIL_B.w"
        />
      </g>
      <path
        :d="ARROW"
        :fill="`url(#${id}-cursor)`"
        :opacity="pieces.arrow"
        paint-order="stroke"
        :stroke="MARK_PLATE_COLOR"
        stroke-linejoin="round"
        :stroke-width="ARROW_CUT * 2"
      />
      <template v-if="wordmark">
        <path
          v-for="(glyph, index) in WORDMARK"
          :key="index"
          class="fill-foreground"
          :d="glyph"
        />
      </template>
    </svg>
  </span>
</template>

<script setup lang="ts">
import type { MarkReveal } from '~/lib/rehearsal-mark';
import { computed, useId } from 'vue';
import { ARROW, ARROW_CUT, FLAT_CURSOR_STOPS, LOCKUP_UNITS, MARK_PLATE_COLOR, MARK_UNITS, SQUIRCLE, TRAIL_A, TRAIL_B, WORDMARK } from '~/lib/rehearsal-mark';

// The mark is the rimmed near-black plate with the plain white cursor on it,
// the design system's flat variant. One root element, and no root-level
// comments: a fragment would drop the caller's classes.
const props = withDefaults(defineProps<{
  /** Render the mark beside the Rehearsal wordmark instead of the mark alone. */
  wordmark?: boolean;
  /**
   * Bring the plate, the trail and the arrow up separately, each at its own
   * opacity. Left out, the mark is whole.
   */
  reveal?: MarkReveal;
}>(), {
  wordmark: false,
  reveal: undefined,
});

const WHOLE: MarkReveal = { plate: 1, trail: 1, arrow: 1 };
const pieces = computed<MarkReveal>(() => props.reveal ?? WHOLE);

const id = useId();
const viewBox = computed(() => (props.wordmark ? `0 0 ${LOCKUP_UNITS} ${MARK_UNITS}` : `0 0 ${MARK_UNITS} ${MARK_UNITS}`));
const aspectRatio = computed(() => (props.wordmark ? `${LOCKUP_UNITS} / ${MARK_UNITS}` : '1 / 1'));
</script>
