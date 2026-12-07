<template>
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
  if (useError().value) {
    await clearError({ redirect: path });
    return;
  }
  await navigateTo(path);
}
</script>
