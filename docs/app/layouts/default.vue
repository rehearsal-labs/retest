<template>
  <div class="min-h-screen bg-background text-foreground">
    <RetestNav />
    <main>
      <slot />
    </main>
    <RetestFooter />
  </div>
</template>

<script setup lang="ts">
// Retest's frame: its own top bar and footer around its page at / and every
// page of its docs under /docs.
</script>
