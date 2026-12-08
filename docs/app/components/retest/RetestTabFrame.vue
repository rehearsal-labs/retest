<template>
  <!-- The panels of a window's tabs. The chosen panel is the only one in the
       flow, so the page is drawn at its height before any script runs; the
       others lie over it, hidden (their own classes say so). When the choice
       changes, the window moves from one height to the next rather than
       jumping, and a reader who asked for less motion sees it jump. -->
  <motion.div
    :animate="height > 0 ? { height } : undefined"
    class="overflow-hidden"
    :initial="false"
    :transition="transition"
  >
    <div ref="frame" class="relative">
      <slot />
    </div>
  </motion.div>
</template>

<script setup lang="ts">
import { motion } from 'motion-v';

const frame = useTemplateRef<HTMLDivElement>('frame');
const { height } = useElementSize(frame, undefined, { box: 'border-box' });

const reducedMotion = usePreferredReducedMotion();
const transition = computed(() => (reducedMotion.value === 'reduce'
  ? { duration: 0 }
  : { duration: 0.3, ease: [0.25, 1, 0.5, 1] as const }));
</script>
