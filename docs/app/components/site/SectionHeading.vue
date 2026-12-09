<template>
  <!-- The head of a section: the same eyebrow, heading and measure every time,
       so the page reads as one document rather than a stack of panels. -->
  <div :class="cn('max-w-3xl', props.class)">
    <!-- Block level, so its top is the heading's top and not a line box
         around an inline element: beside a stage, the two share one line. -->
    <Eyebrow
      v-if="eyebrow"
      class="flex"
      dot
    >
      <span>{{ eyebrow }}</span>
    </Eyebrow>
    <h2
      class="display text-balance text-3xl leading-tight text-foreground md:text-4xl"
      :class="eyebrow ? 'mt-4' : ''"
    >
      {{ heading }}
    </h2>
    <p
      v-if="supporting"
      class="mt-4 max-w-2xl text-lg leading-relaxed text-muted-foreground"
    >
      {{ supporting }}
    </p>
  </div>
</template>

<script setup lang="ts">
import type { HTMLAttributes } from 'vue';
import { cn } from '~/lib/utils';

const props = defineProps<{
  eyebrow?: string;
  heading: string;
  supporting?: string;
  class?: HTMLAttributes['class'];
}>();
</script>
