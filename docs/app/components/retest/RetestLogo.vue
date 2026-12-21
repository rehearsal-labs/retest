<template>
  <span class="relative inline-block aspect-square align-middle leading-none">
    <svg
      aria-hidden="true"
      class="absolute inset-0 size-full"
      fill="none"
      :viewBox="`0 0 ${MARK_UNITS} ${MARK_UNITS}`"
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
        <linearGradient :id="`${id}-cursor`" x1="0" x2="0.35" y1="0" y2="1">
          <stop
            v-for="stop in FLAT_CURSOR_STOPS"
            :key="stop.offset"
            :offset="stop.offset"
            :stop-color="stop.color"
          />
        </linearGradient>
      </defs>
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
      <path
        :d="RING_PATH"
        stroke="#ffffff"
        stroke-linecap="round"
        :stroke-opacity="RING_OPACITY"
        :stroke-width="RING_WIDTH"
      />
      <path
        :d="ARROW"
        :fill="`url(#${id}-cursor)`"
        paint-order="stroke"
        :stroke="MARK_PLATE_COLOR"
        stroke-linejoin="round"
        :stroke-width="(ARROW_CUT * 2) / CURSOR_SCALE"
        :transform="CURSOR_TRANSFORM"
      />
    </svg>
  </span>
</template>

<script setup lang="ts">
import { useId } from 'vue';
import { ARROW, ARROW_CUT, FLAT_CURSOR_STOPS, MARK_PLATE_COLOR, MARK_UNITS, SQUIRCLE } from '~/lib/rehearsal-mark';
import { CURSOR_SCALE, CURSOR_TRANSFORM, RING_OPACITY, RING_PATH, RING_WIDTH } from '~/lib/retest-mark';

// Rehearsal's plate and its flat white cursor, as RehearsalLogo draws them,
// with the cursor on a ring. One root element, and no root-level comments: a
// fragment would drop the caller's classes.
const id = useId();
</script>
