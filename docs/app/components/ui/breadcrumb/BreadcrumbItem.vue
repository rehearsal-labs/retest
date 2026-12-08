<template>
  <li
    :class="cn('inline-flex items-center gap-1.5', props.class)"
    data-slot="breadcrumb-item"
  >
    <slot />
  </li>
</template>

<script lang="ts" setup>
import type { HTMLAttributes } from 'vue';
import { cn } from '~/lib/utils';

const props = defineProps<{
  class?: HTMLAttributes['class'];
}>();
</script>
