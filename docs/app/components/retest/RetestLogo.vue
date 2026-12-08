<template>
  <span :class="cn('inline-flex items-center gap-2 text-foreground', props.class)">
    <svg
      aria-hidden="true"
      class="size-6 shrink-0"
      viewBox="0 0 32 32"
      xmlns="http://www.w3.org/2000/svg"
    >
      <rect width="32" height="32" rx="7" fill="currentColor" />
      <g class="fill-background">
        <circle cx="9" cy="9" r="2.2" />
        <circle cx="15.5" cy="9" r="2.2" />
        <circle cx="22" cy="9" r="2.2" />
        <circle cx="9" cy="15.5" r="2.2" />
        <circle cx="15.5" cy="15.5" r="2.2" />
        <circle cx="22" cy="15.5" r="2.2" />
        <circle cx="9" cy="22" r="2.2" />
        <circle cx="18.5" cy="22" r="2.2" />
      </g>
    </svg>
    <span class="font-sans text-lg font-semibold tracking-tight">Retest</span>
  </span>
</template>

<script setup lang="ts">
import type { HTMLAttributes } from 'vue';
import { cn } from '~/lib/utils';

const props = defineProps<{ class?: HTMLAttributes['class'] }>();
</script>
