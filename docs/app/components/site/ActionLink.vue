<template>
  <Button
    v-bind="target"
    :class="props.class"
    :size="size"
    :variant="variant"
  >
    <slot />
    <ArrowRightIcon
      v-if="arrow"
      class="opacity-80"
    />
  </Button>
</template>

<script setup lang="ts">
import type { ButtonVariants } from '~/components/ui/button';
import type { HTMLAttributes } from 'vue';
import { ArrowRightIcon } from '@lucide/vue';
import { NuxtLink } from '#components';

const props = withDefaults(defineProps<{
  to: string;
  variant?: ButtonVariants['variant'];
  size?: ButtonVariants['size'];
  arrow?: boolean;
  class?: HTMLAttributes['class'];
}>(), {
  variant: 'default',
  size: 'default',
});

// Internal routes go through the router; app and mail links leave the site.
const target = computed(() => (/^(?:https?:)?\/\//.test(props.to) || props.to.startsWith('mailto:')
  ? { as: 'a', href: props.to }
  : { as: NuxtLink, to: props.to }));
</script>
