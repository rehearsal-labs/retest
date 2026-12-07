<template>
  <ListboxRoot
    ref="listboxRef"
    v-bind="forwarded"
    :class="cn('bg-popover text-popover-foreground flex h-full w-full flex-col overflow-hidden rounded-xl', props.class)"
    data-slot="command"
  >
    <slot />
  </ListboxRoot>
</template>

<script setup lang="ts">
import type { ListboxRootEmits, ListboxRootProps } from 'reka-ui';
import type { HTMLAttributes } from 'vue';
import { reactiveOmit } from '@vueuse/core';
import { ListboxRoot, useFilter, useForwardPropsEmits } from 'reka-ui';
import { reactive, ref, useTemplateRef, watch } from 'vue';
import { cn } from '~/lib/utils';
import { provideCommandContext } from '.';

const props = withDefaults(defineProps<ListboxRootProps & {
  class?: HTMLAttributes['class'];
  filterFunction?: (value: string, search: string) => boolean;
}>(), {
  modelValue: '',
  highlightOnHover: true,
});

const emits = defineEmits<ListboxRootEmits>();
const delegatedProps = reactiveOmit(props, 'class', 'filterFunction');
const forwarded = useForwardPropsEmits(delegatedProps, emits);

const listboxRef = useTemplateRef<{ highlightFirstItem?: () => void }>('listboxRef');
const allItems = ref<Map<string, string>>(new Map());
const allGroups = ref<Map<string, Set<string>>>(new Map());

const { contains } = useFilter({ sensitivity: 'base' });
const filterState = reactive({
  search: '',
  filtered: {
    count: 0,
    items: new Map() as Map<string, number>,
    groups: new Set() as Set<string>,
  },
});

function filterItems() {
  if (!filterState.search) {
    filterState.filtered.count = allItems.value.size;
    return;
  }

  filterState.filtered.groups = new Set();
  let itemCount = 0;

  for (const [id, value] of allItems.value) {
    const score = props.filterFunction
      ? props.filterFunction(value, filterState.search)
      : contains(value, filterState.search);
    filterState.filtered.items.set(id, score ? 1 : 0);
    if (score) itemCount += 1;
  }

  for (const [groupId, group] of allGroups.value) {
    for (const itemId of group) {
      if ((filterState.filtered.items.get(itemId) ?? 0) > 0) {
        filterState.filtered.groups.add(groupId);
        break;
      }
    }
  }

  filterState.filtered.count = itemCount;
}

watch(() => filterState.search, () => {
  filterItems();
  listboxRef.value?.highlightFirstItem?.();
}, { flush: 'post' });

watch([() => allItems.value.size, () => allGroups.value.size], () => {
  if (filterState.search) filterItems();
}, { flush: 'post' });

provideCommandContext({ allItems, allGroups, filterState });
</script>
