<template>
  <!-- A chapter's name above its heading: a pill with the chapter's coloured
       dot, as rehearsal.dev draws its steps. -->
  <span
    class="inline-flex h-8 items-center gap-2 rounded-full border border-border bg-background px-3.5 text-sm
      font-medium text-foreground"
  >
    <span aria-hidden="true" class="size-2 rounded-full bg-current" :class="CHAPTERS[chapter].ink" />
    {{ CHAPTERS[chapter].name }}
  </span>
</template>

<script setup lang="ts">
import type { Chapter } from '~/utils/chapters';

import { CHAPTERS } from '~/utils/chapters';

defineProps<{ chapter: Chapter }>();
</script>
