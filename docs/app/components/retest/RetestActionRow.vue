<template>
  <!-- The two ways in, the same height side by side: the docs' quick start,
       and the command that installs Retest. On a phone they stack, each the
       width of the column. The row stands a layer above the lines of text
       around it (z-10 in the opening), so the install card opens over the
       facts line and everything else under it, and every row of it can be
       clicked. -->
  <div :class="cn('relative z-20 flex flex-col items-center', props.class)">
    <div class="flex w-full max-w-sm flex-col items-stretch gap-3 sm:w-auto sm:max-w-none sm:flex-row sm:items-center">
      <Button
        asChild
        class="group hover:bg-primary-hover"
        size="lg"
      >
        <NuxtLink to="/docs/start">
          Get started
          <ArrowRightIcon
            aria-hidden="true"
            class="transition-transform duration-200 ease-out group-hover:translate-x-0.5
              motion-reduce:transition-none"
          />
        </NuxtLink>
      </Button>
      <RetestInstallCommand @failed="failed = true" />
    </div>

    <p
      v-if="failed"
      class="mt-3 text-13 text-mark-fail-text"
      role="status"
    >
      Could not copy. Select the text to copy it.
    </p>
  </div>
</template>

<script setup lang="ts">
import type { HTMLAttributes } from 'vue';
import { ArrowRightIcon } from '@lucide/vue';
import { cn } from '~/lib/utils';

const props = defineProps<{ class?: HTMLAttributes['class'] }>();

const failed = ref(false);
</script>
