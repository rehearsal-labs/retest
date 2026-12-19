<template>
  <!-- A browser window for the homepage's pictures: three dots and the page's
       address in the bar, and the page in the slot. -->
  <div class="overflow-hidden rounded-xl border border-border bg-background shadow-lg shadow-foreground/5">
    <div class="flex items-center gap-3 border-b border-border bg-surface-1 px-4 py-2.5">
      <span aria-hidden="true" class="flex gap-1.5">
        <span v-for="dot in 3" :key="dot" class="size-2.5 rounded-full bg-border-strong" />
      </span>
      <span class="mx-auto truncate rounded-md bg-surface-2 px-3 py-1 font-mono text-xs text-muted-foreground">
        {{ address }}
      </span>
      <span aria-hidden="true" class="w-12" />
    </div>
    <slot />
  </div>
</template>

<script setup lang="ts">
withDefaults(defineProps<{ address?: string }>(), { address: 'localhost:3000' });
</script>
