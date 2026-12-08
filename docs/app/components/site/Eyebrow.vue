<template>
  <p :class="cn('eyebrow inline-flex items-center gap-2', props.class)">
    <span
      v-if="dot"
      aria-hidden="true"
      class="size-1.5 rounded-full bg-primary"
    />
    <slot />
  </p>
</template>

<script setup lang="ts">
import type { HTMLAttributes } from 'vue';
import { cn } from '~/lib/utils';

const props = defineProps<{ dot?: boolean; class?: HTMLAttributes['class'] }>();
</script>
