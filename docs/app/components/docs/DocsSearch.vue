<template>
  <!-- The docs search, high on the screen like the app's command palette. The
       list is the docs' own ranking (app/docs/search.ts), so the command list is
       told to keep every row it is given. Esc closes it. -->
  <Dialog v-model:open="open">
    <DialogContent
      class="top-20 translate-y-0 gap-0 overflow-hidden p-0 sm:top-24 sm:max-w-xl"
      :showCloseButton="false"
      @close-auto-focus="followChoice"
    >
      <DialogHeader class="sr-only">
        <DialogTitle>Search the docs</DialogTitle>
        <DialogDescription>Type a few words to find a page or a section.</DialogDescription>
      </DialogHeader>
      <Command
        class="bg-transparent"
        :filterFunction="keepEveryRow"
        @update:model-value="go"
      >
        <DocsSearchResults />
      </Command>
    </DialogContent>
  </Dialog>
</template>

<script setup lang="ts">
const open = defineModel<boolean>('open', { default: false });

function keepEveryRow(): boolean {
  return true;
}

// The page moves only once the dialog has closed: while it is open the page
// cannot scroll, and closing it would put the reader back where they were.
const chosen = ref<string | null>(null);

function go(value: unknown) {
  if (typeof value !== 'string' || !value) return;
  chosen.value = value;
  open.value = false;
}

async function followChoice(event: Event) {
  const path = chosen.value;
  if (!path) return;
  event.preventDefault();
  chosen.value = null;
  await navigateTo(path);
}
</script>
