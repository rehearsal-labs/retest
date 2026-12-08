<template>
  <Primitive
    :as="as"
    :asChild="asChild"
    :class="cn('hover:text-foreground transition-colors', props.class)"
    data-slot="breadcrumb-link"
  >
    <slot />
  </Primitive>
</template>

<script lang="ts" setup>
import type { PrimitiveProps } from 'reka-ui';
import type { HTMLAttributes } from 'vue';
import { Primitive } from 'reka-ui';
import { cn } from '~/lib/utils';

const props = withDefaults(defineProps<PrimitiveProps & { class?: HTMLAttributes['class'] }>(), {
  as: 'a',
});
</script>
