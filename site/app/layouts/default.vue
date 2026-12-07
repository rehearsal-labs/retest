<template>
  <div class="flex min-h-screen flex-col bg-background text-foreground">
    <RetestNav />
    <main class="flex-1">
      <slot />
    </main>
    <RetestFooter />
    <DocsSearch v-model:open="searchOpen" />
  </div>
</template>

<script setup lang="ts">
const searchOpen = useDocsSearchOpen();

useEventListener('keydown', (event: KeyboardEvent) => {
  if (event.key?.toLowerCase() !== 'k' || !(event.metaKey || event.ctrlKey)) return;
  event.preventDefault();
  searchOpen.value = !searchOpen.value;
});
</script>
