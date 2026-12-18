<template>
  <NuxtLink
    class="group inline-flex h-8 max-w-full items-center gap-2.5 rounded-full border border-border bg-surface-1 pr-3.5
      pl-1 text-13 transition-colors duration-200 hover:border-border-strong motion-reduce:transition-none"
    to="/docs/start"
  >
    <span class="rounded-full bg-foreground px-2.5 py-0.5 text-xs font-semibold text-background">Beta</span>
    <span
      class="min-w-0 truncate text-muted-foreground transition-colors duration-200 group-hover:text-foreground
        motion-reduce:transition-none"
    >Get started with Retest 2.0</span>
    <ArrowRightIcon aria-hidden="true" class="size-3.5 shrink-0 text-muted-foreground" />
  </NuxtLink>
</template>

<script setup lang="ts">
import { ArrowRightIcon } from '@lucide/vue';
</script>
