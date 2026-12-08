<template>
  <Primitive
    :as="as"
    :asChild="asChild"
    :class="cn(buttonVariants({ variant, size, shape }), props.class)"
    data-slot="button"
  >
    <slot />
  </Primitive>
</template>

<script setup lang="ts">
import type { PrimitiveProps } from 'reka-ui';
import type { HTMLAttributes } from 'vue';
import type { ButtonVariants } from '.';
import { Primitive } from 'reka-ui';
import { cn } from '~/lib/utils';
import { buttonVariants } from '.';

type Props = {
  variant?: ButtonVariants['variant'];
  size?: ButtonVariants['size'];
  shape?: ButtonVariants['shape'];
  class?: HTMLAttributes['class'];
} & PrimitiveProps;

const props = withDefaults(defineProps<Props>(), {
  as: 'button',
});
</script>
