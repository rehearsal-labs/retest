<template>
  <kbd
    :class="cn(
      'bg-muted text-muted-foreground pointer-events-none inline-flex h-5 w-fit min-w-5 items-center justify-center gap-1 rounded-xs px-1 font-sans text-xs font-medium select-none',
      '[&_svg:not([class*=size-])]:size-3',
      'dark:[[data-slot=tooltip-content]_&]:bg-zinc-50/15 dark:[[data-slot=tooltip-content]_&]:text-zinc-50',
      props.class,
    )"
  >
    <slot />
  </kbd>
</template>

<script setup lang="ts">
import type { HTMLAttributes } from 'vue';
import { cn } from '~/lib/utils';

const props = defineProps<{
  class?: HTMLAttributes['class'];
}>();
</script>
