<template>
  <!-- One line of code in the agent session, coloured by token. A narrow
       panel wraps it after a dot, a bracket or a comma, as an editor's soft
       wrap does, rather than in the middle of a name. -->
  <span class="whitespace-pre-wrap wrap-anywhere">
    <template v-for="(token, index) in tokens" :key="index">
      <span :class="CODE_TONE_CLASS[token.tone]">{{ token.text }}</span><wbr v-if="token.tone === 'punctuation'">
    </template>
  </span>
</template>

<script setup lang="ts">
import type { CodeToken } from '~~/shared/highlight';

defineProps<{ tokens: CodeToken[] }>();
</script>
