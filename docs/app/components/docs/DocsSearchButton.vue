<template>
  <!-- Opens the search. It reads as the search field it stands for, a pill like
       every search box in the product, with its shortcut at the end where
       there is a keyboard to press it on. -->
  <button
    class="flex h-9 w-full items-center gap-2 rounded-full border border-input bg-background pr-2 pl-3 text-sm
      text-muted-foreground shadow-xs transition-colors hover:text-foreground dark:bg-input/30"
    type="button"
  >
    <SearchIcon
      aria-hidden="true"
      class="size-4 shrink-0"
    />
    <span class="flex-1 text-left">Search docs</span>
    <Kbd
      aria-hidden="true"
      class="pointer-coarse:hidden"
    >
      {{ shortcut }}
    </Kbd>
  </button>
</template>

<script setup lang="ts">
import { SearchIcon } from '@lucide/vue';

// The page is rendered before anyone knows the keyboard, so it starts with the
// Mac key and changes once the browser says otherwise.
const shortcut = ref('⌘ K');

onMounted(() => {
  if (!/Mac|iPhone|iPad/.test(navigator.userAgent)) shortcut.value = 'Ctrl K';
});
</script>
