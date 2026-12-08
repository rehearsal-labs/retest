<template>
  <!-- What a field holds as the test types into it: the letters typed so far,
       or a dot for each letter of a secret, which is never written out, and
       the field's placeholder until the first letter. The caret shows while
       the field is being typed into. -->
  <span class="flex min-w-0 items-center">
    <span v-if="dots > 0" class="truncate tracking-wider">{{ '•'.repeat(dots) }}</span>
    <span v-else-if="value" class="truncate" :class="props.class">{{ value }}</span>
    <span v-if="caret" class="retest-stage-caret mx-px h-3 w-px shrink-0 bg-foreground" />
    <span v-if="!value && dots === 0" class="truncate text-muted-foreground">{{ placeholder }}</span>
  </span>
</template>

<script setup lang="ts">
import type { HTMLAttributes } from 'vue';

const props = withDefaults(defineProps<{
  value?: string;
  /** How many letters of a secret have been typed. */
  dots?: number;
  placeholder?: string;
  caret?: boolean;
  /** Classes for the typed value, such as the mono face for an id. */
  class?: HTMLAttributes['class'];
}>(), {
  value: '',
  dots: 0,
  placeholder: '',
  caret: false,
  class: undefined,
});
</script>
