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
      <g :opacity="ARROWS_OPACITY">
        <path
          v-for="arc in ARROW_ARCS"
          :key="arc"
          :d="arc"
          fill="none"
          stroke="#ffffff"
          stroke-linecap="round"
          :stroke-width="ARROWS_WIDTH"
        />
        <path
          v-for="head in ARROW_HEADS"
          :key="head"
          :d="head"
          fill="#ffffff"
          stroke="#ffffff"
          stroke-linejoin="round"
          :stroke-width="HEAD_ROUNDING"
        />
      </g>
      <g :transform="INNER_TRANSFORM">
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
        <path
          :d="ARROW"
          :fill="`url(#${id}-cursor)`"
          paint-order="stroke"
          :stroke="MARK_PLATE_COLOR"
          stroke-linejoin="round"
          :stroke-width="ARROW_CUT * 2"
        />
      </g>
    </svg>
  </span>
</template>

<script setup lang="ts">
import { useId } from 'vue';
import { ARROW, ARROW_CUT, FLAT_CURSOR_STOPS, MARK_PLATE_COLOR, MARK_UNITS, SQUIRCLE, TRAIL_A, TRAIL_B } from '~/lib/rehearsal-mark';
import { ARROW_ARCS, ARROW_HEADS, ARROWS_OPACITY, ARROWS_WIDTH, HEAD_ROUNDING, INNER_TRANSFORM } from '~/lib/retest-mark';

// Rehearsal's plate, two arrows going round, and Rehearsal's own mark, trail
// bars and cursor as RehearsalLogo draws them, shrunk into the middle. One root
// element, and no root-level comments: a fragment would drop the caller's
// classes.
const id = useId();
</script>
