<template>
  <!-- Retest's card in the homepage's pictures: Retest's mark and name with
       the test file beside them, then what Retest has to say in the slot. -->
  <div class="rounded-xl border border-border bg-background p-5 shadow-lg shadow-foreground/5 sm:p-6">
    <div class="flex items-center gap-2 text-13 text-muted-foreground">
      <RehearsalLogo aria-hidden="true" class="size-4" />
      <span class="font-medium text-foreground">Retest</span>
      <span v-if="file" class="truncate font-mono text-xs">{{ file }}</span>
    </div>
    <slot />
  </div>
</template>

<script setup lang="ts">
defineProps<{ file?: string }>();
</script>
