<template>
  <!-- An element a check has just passed on: the pass mark beside it and a
       hairline round it in the pass colour, for a moment, then gone again. -->
  <span class="relative inline-flex min-w-0 items-center gap-1">
    <span
      class="pointer-events-none absolute -inset-x-1.5 -inset-y-0.5 rounded-sm border border-mark-pass
        transition-opacity duration-300 motion-reduce:transition-none"
      :class="passed ? 'opacity-100' : 'opacity-0'"
    />
    <span class="min-w-0 truncate"><slot /></span>
    <CheckIcon
      class="size-3 shrink-0 text-mark-pass transition-opacity duration-300 motion-reduce:transition-none"
      :class="passed ? 'opacity-100' : 'opacity-0'"
      :strokeWidth="3"
    />
  </span>
</template>

<script setup lang="ts">
import { CheckIcon } from '@lucide/vue';

defineProps<{ passed: boolean }>();
</script>
