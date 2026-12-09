<template>
  <!-- The word after something Rehearsal does not do yet. It stays part of the
       line it follows, fainter than the words around it and one type step
       smaller, which the caller sets. It is never a pill, so it reads as a
       plain fact rather than a badge. -->
  <span :class="cn('font-normal text-muted-foreground', props.class)">Soon</span>
</template>

<script setup lang="ts">
import type { HTMLAttributes } from 'vue';
import { cn } from '~/lib/utils';

const props = defineProps<{ class?: HTMLAttributes['class'] }>();
</script>
