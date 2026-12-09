<template>
  <!-- Copies the page as Markdown, the same text as its .md twin, for pasting
       into a chat with a coding agent. -->
  <Button
    class="shrink-0"
    size="sm"
    variant="outline"
    @click="copy(markdown)"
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

defineProps<{ markdown: string }>();

const { copy, copied } = useClipboard({ copiedDuring: 1600, legacy: true });
</script>
