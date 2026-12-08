<template>
  <!-- The written pages either side, in its site's reading order. -->
  <nav
    v-if="previous || next"
    aria-label="Previous and next pages"
    class="grid gap-3 sm:grid-cols-2"
  >
    <NuxtLink
      v-if="previous"
      class="group flex flex-col gap-1 rounded-xl border border-border p-4 transition-colors hover:bg-surface-1"
      :to="previous.path"
    >
      <span class="flex items-center gap-1.5 text-13 text-muted-foreground">
        <ArrowLeftIcon
          aria-hidden="true"
          class="size-3.5"
        />
        Previous
      </span>
      <span class="font-medium text-foreground">{{ previous.title }}</span>
    </NuxtLink>
    <NuxtLink
      v-if="next"
      class="group flex flex-col items-end gap-1 rounded-xl border border-border p-4 text-right transition-colors
        hover:bg-surface-1 sm:col-start-2"
      :to="next.path"
    >
      <span class="flex items-center gap-1.5 text-13 text-muted-foreground">
        Next
        <ArrowRightIcon
          aria-hidden="true"
          class="size-3.5"
        />
      </span>
      <span class="font-medium text-foreground">{{ next.title }}</span>
    </NuxtLink>
  </nav>
</template>

<script setup lang="ts">
import type { DocMeta } from '~~/shared/docs-types';
import { ArrowLeftIcon, ArrowRightIcon } from '@lucide/vue';

defineProps<{ previous?: DocMeta; next?: DocMeta }>();
</script>
