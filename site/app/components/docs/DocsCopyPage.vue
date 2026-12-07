<template>
  <Button
    class="shrink-0"
    size="sm"
    variant="outline"
    @click="copyPage"
  >
    <CheckIcon
      v-if="copied"
      aria-hidden="true"
    />
    <CopyIcon
      v-else
      aria-hidden="true"
    />
    <span aria-live="polite">{{ copied ? 'Copied' : 'Copy page' }}</span>
  </Button>
</template>

<script setup lang="ts">
import { CheckIcon, CopyIcon } from '@lucide/vue';

const props = defineProps<{ mdPath: string }>();

const { copy, copied } = useClipboard({ copiedDuring: 1600, legacy: true });

async function copyPage() {
  try {
    const markdown = await $fetch<string>(props.mdPath, { responseType: 'text' });
    await copy(markdown);
  }
  catch {
    // Copy may fail if the markdown file or clipboard is unavailable.
  }
}
</script>
