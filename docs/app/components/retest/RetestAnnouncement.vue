<template>
  <!-- What the latest release adds, as one pill that leads to the changelog:
       the line in the quiet colour, a short hairline, and the way in with its
       arrow in the text colour. Pointing at it steps the border and the words
       up and leans the arrow the way the link goes, which stays put for a
       reader who asked for less motion. On a phone it keeps to one line by
       naming the release alone. -->
  <NuxtLink
    class="inline-flex h-8 max-w-full items-center gap-2.5 rounded-full border border-border bg-surface-1 px-3.5
      text-13 transition-colors duration-200 hover:border-border-strong motion-reduce:transition-none"
    to="/docs/changelog"
    @blur="pointed = false"
    @focus="pointed = true"
    @pointerenter="pointed = true"
    @pointerleave="pointed = false"
  >
    <span
      class="min-w-0 truncate transition-colors duration-200 motion-reduce:transition-none"
      :class="pointed ? 'text-foreground' : 'text-muted-foreground'"
    >
      <span class="sm:hidden">Retest 0.7.0</span>
      <span class="hidden sm:inline">Retest 0.7.0 adds retries, block hooks and watch mode</span>
    </span>
    <span aria-hidden="true" class="h-3.5 w-px shrink-0 bg-border" />
    <span class="inline-flex shrink-0 items-center gap-1 font-medium text-foreground">
      See what's new
      <motion.span
        :animate="{ x: pointed && !still ? 2 : 0 }"
        aria-hidden="true"
        class="inline-flex"
        :initial="false"
        :transition="NUDGE"
      >
        <ArrowRightIcon class="size-3.5" />
      </motion.span>
    </span>
  </NuxtLink>
</template>

<script setup lang="ts">
import { ArrowRightIcon } from '@lucide/vue';
import { motion } from 'motion-v';

const pointed = ref(false);
const reducedMotion = usePreferredReducedMotion();
const still = computed(() => reducedMotion.value === 'reduce');
const NUDGE = { duration: 0.2, ease: 'easeOut' } as const;
</script>
