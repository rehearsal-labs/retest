<template>
  <TabsList
    v-bind="delegatedProps"
    :class="cn(
      'group/tabs bg-muted text-muted-foreground inline-flex h-9 items-center justify-center p-1',
      variant === 'fill' ? 'w-full rounded-full' : 'w-fit rounded-full',
      props.class,
    )"
    data-slot="tabs-list"
    :data-variant="variant"
  >
    <slot />
  </TabsList>
</template>

<script setup lang="ts">
import type { TabsListProps } from 'reka-ui';
import type { HTMLAttributes } from 'vue';
import { cn } from '~/lib/utils';
import { reactiveOmit } from '@vueuse/core';
import { TabsList } from 'reka-ui';

// A tab list that hugs its labels is a pill group; one that stretches edge to
// edge is a full-width pill group: same pill segments, stretched to the container.
export type TabsListVariant = 'hug' | 'fill';

const props = withDefaults(defineProps<TabsListProps & { class?: HTMLAttributes['class']; variant?: TabsListVariant }>(), {
  variant: 'hug',
});

const delegatedProps = reactiveOmit(props, 'class', 'variant');
</script>
