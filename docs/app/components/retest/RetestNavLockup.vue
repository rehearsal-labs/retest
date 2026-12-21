<template>
  <!-- Retest as a product of Rehearsal: Rehearsal's lockup as the site's own
       bar draws it, home to the main site, a small chevron, then Retest's name,
       home to this site. The chevron and the name are drawn in the lockup's own
       frame, 404 units tall at the same height, so the name stands on the
       wordmark's baseline wherever the browser rounds its text. Each link
       wraps its own drawing so each gets the page's focus ring. The top bar
       shows Retest's own mark and name, the name as far from the mark as
       Rehearsal's wordmark is in its lockup; the footer shows Rehearsal's
       whole lockup, the chevron and Retest's name. -->
  <div :class="cn('flex items-start', props.class)">
    <NuxtLink
      v-if="!props.nameOnly"
      aria-label="Rehearsal home"
      class="inline-flex rounded-sm"
      to="https://rehearsal.dev"
    >
      <RehearsalLogo
        aria-hidden="true"
        class="h-7 w-auto"
        wordmark
      />
    </NuxtLink>
    <svg
      v-if="!props.nameOnly"
      aria-hidden="true"
      class="block h-7 w-auto shrink-0"
      fill="none"
      :viewBox="`0 0 ${CHEVRON_BOX} ${MARK_UNITS}`"
      xmlns="http://www.w3.org/2000/svg"
    >
      <path
        class="stroke-muted-foreground"
        :d="CHEVRON_PATH"
        stroke-linecap="round"
        stroke-linejoin="round"
        :stroke-width="CHEVRON_STROKE"
      />
    </svg>
    <NuxtLink
      aria-label="Retest"
      class="flex shrink-0 items-start rounded-sm text-foreground transition-opacity hover:opacity-70"
      to="/"
    >
      <RetestLogo
        v-if="props.nameOnly"
        aria-hidden="true"
        class="h-7 w-auto"
      />
      <svg
        aria-hidden="true"
        class="block h-7 w-auto overflow-visible"
        :viewBox="`${-nameLead} 0 ${RETEST_INK_WIDTH + nameLead} ${MARK_UNITS}`"
        xmlns="http://www.w3.org/2000/svg"
      >
        <text
          class="font-sans"
          dominant-baseline="alphabetic"
          :dx="`0 ${RETEST_R_TO_E}`"
          fill="currentColor"
          :font-size="RETEST_FONT_SIZE"
          :font-weight="RETEST_FONT_WEIGHT"
          letter-spacing="0"
          :x="-RETEST_INK_LEFT"
          :y="WORDMARK_BASELINE"
        >Retest</text>
      </svg>
    </NuxtLink>
  </div>
</template>

<script setup lang="ts">
import type { HTMLAttributes } from 'vue';
import { cn } from '~/lib/utils';
import { LOCKUP_UNITS, MARK_UNITS, WORDMARK_BOX } from '~/lib/rehearsal-mark';

const props = defineProps<{ class?: HTMLAttributes['class']; nameOnly?: boolean }>();

// Everything below is in the lockup's units: the mark is 404 tall, and the
// wordmark's paths in WORDMARK are drawn in the same frame.

/** Where the wordmark's letters stand: the flat feet of R, h, r and l. */
const WORDMARK_BASELINE = 311;

/** The top of the wordmark's lowercase letters: the flat top of its r. */
const WORDMARK_X_HEIGHT_TOP = 163.728;

/** The lockup's frame runs a fraction of a unit past the wordmark's last stem. */
const LOCKUP_TRAILING = LOCKUP_UNITS - (WORDMARK_BOX.x + WORDMARK_BOX.w);

// Retest is set in Geist to match the wordmark's R, measured rather than
// assumed. Each was rendered in headless Chromium with the site's Geist
// loaded, the wordmark's R path beside an SVG text R in the same frame at one
// unit a CSS pixel and two device pixels a unit, then read off the pixels:
// - Geist's capital is 0.71 of its size (an R at 1000px is 710px tall), so
//   this size gives the wordmark's cap height, top 114.5 and baseline 311
//   for both.
// - At weight 690 the R's stem, read 30 units above the baseline, is 41.5
//   units, the wordmark's own; 680 gives 40.5 and 700 gives 42.
// - With no letter spacing, the gaps between letters both faces draw alike
//   (e to h, h to e, e to a, s to a) fall within a unit of the wordmark's. Only
//   R to e differs: 19.5 units in Geist against 13.25 in the wordmark, so the
//   e moves left by the difference.
// - The ink of the whole word at these settings starts 20.63 units right of
//   the text's origin and is 868.44 units wide, which sizes the drawing to
//   the letters with nothing either side.
const GEIST_CAP_HEIGHT = 0.71;
const RETEST_FONT_SIZE = (WORDMARK_BASELINE - WORDMARK_BOX.y) / GEIST_CAP_HEIGHT;
const RETEST_FONT_WEIGHT = 690;
const RETEST_R_TO_E = -6.1;
const RETEST_INK_LEFT = 20.63;
const RETEST_INK_WIDTH = 868.44;

/** Beside the mark alone, the name starts where the wordmark starts in the lockup. */
const nameLead = props.nameOnly ? WORDMARK_BOX.x - MARK_UNITS : 0;

// The chevron is Lucide's chevron-right at the size it was drawn before,
// arms at 45 degrees, centred on the middle of the wordmark's lowercase
// letters, with the same space of ink to ink on either side.
const CHEVRON_ARM = 58;
const CHEVRON_STROKE = 19;
const CHEVRON_GAP = 172;
const CHEVRON_MIDDLE = (WORDMARK_X_HEIGHT_TOP + WORDMARK_BASELINE) / 2;
const CHEVRON_START = CHEVRON_GAP - LOCKUP_TRAILING + CHEVRON_STROKE / 2;
const CHEVRON_BOX = CHEVRON_START + CHEVRON_ARM + CHEVRON_STROKE / 2 + CHEVRON_GAP;
const CHEVRON_PATH = [
  `M${CHEVRON_START} ${CHEVRON_MIDDLE - CHEVRON_ARM}`,
  `L${CHEVRON_START + CHEVRON_ARM} ${CHEVRON_MIDDLE}`,
  `L${CHEVRON_START} ${CHEVRON_MIDDLE + CHEVRON_ARM}`,
].join('');
</script>
