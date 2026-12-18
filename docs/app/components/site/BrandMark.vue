<template>
  <!-- A real brand mark: the owner's official path from the Simple Icons set,
       never drawn by hand. It is a compatibility mark, so by default it takes
       the colour of the text around it; `brandColor` paints it the brand's
       documented colour for the current theme, for a row where marks stand
       alone. -->
  <svg
    :aria-label="icon.title"
    :class="props.class"
    fill="currentColor"
    role="img"
    :style="brandColor ? { color: `light-dark(${icon.light}, ${icon.dark})` } : undefined"
    :viewBox="icon.viewBox ?? '0 0 24 24'"
    xmlns="http://www.w3.org/2000/svg"
  >
    <path :d="icon.path" />
  </svg>
</template>

<script setup lang="ts">
import type { HTMLAttributes } from 'vue';
import type { BrandIconKey } from '~/utils/brand-icons';

import { BRAND_ICONS } from '~/utils/brand-icons';

const props = defineProps<{
  name: BrandIconKey;
  brandColor?: boolean;
  class?: HTMLAttributes['class'];
}>();

const icon = computed(() => BRAND_ICONS[props.name]);
</script>
