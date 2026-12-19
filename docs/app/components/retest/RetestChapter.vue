<template>
  <!-- One chapter: the words in one half and the picture in the other,
       swapping sides from chapter to chapter down the page. On a narrow
       screen the words come first. -->
  <div class="grid grid-cols-1 items-center gap-10 lg:grid-cols-2 lg:gap-16">
    <div :class="pictureFirst ? 'lg:order-2' : ''">
      <RetestChapterLabel class="mb-5" :chapter="chapter" />
      <SectionHeading :heading="heading" :supporting="supporting" />
      <slot name="words" />
    </div>
    <div :class="pictureFirst ? 'lg:order-1' : ''">
      <slot />
    </div>
  </div>
</template>

<script setup lang="ts">
import type { Chapter } from '~/utils/chapters';

defineProps<{
  chapter: Chapter;
  heading: string;
  supporting?: string;
  pictureFirst?: boolean;
}>();
</script>
