<template>
  <div class="flex min-h-screen flex-col bg-background text-foreground">
    <a
      class="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-60 focus:rounded-full focus:bg-primary focus:px-4 focus:py-2 focus:text-sm focus:font-medium focus:text-primary-foreground"
      href="#content"
    >
      Skip to content
    </a>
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
