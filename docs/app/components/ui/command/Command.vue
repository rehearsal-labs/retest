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
  // The pointer moves the highlight as the arrow keys do; without this a mouse
  // hover changes nothing and the list reads as dead.
  highlightOnHover: true,
});

const emits = defineEmits<ListboxRootEmits>();

const delegatedProps = reactiveOmit(props, 'class', 'filterFunction');

const forwarded = useForwardPropsEmits(delegatedProps, emits);

// ListboxRoot is a generic functional component, so `InstanceType<typeof ListboxRoot>`
// doesn't satisfy `new (...args: any) => any`. A structural ref type is enough here.
const listboxRef = useTemplateRef<{ highlightFirstItem?: () => void }>('listboxRef');

const allItems = ref<Map<string, string>>(new Map());
const allGroups = ref<Map<string, Set<string>>>(new Map());

const { contains } = useFilter({ sensitivity: 'base' });
const filterState = reactive({
  search: '',
  filtered: {
    /** The count of all visible items. */
    count: 0,
    /** Map from visible item id to its search score. */
    items: new Map() as Map<string, number>,
    /** Set of groups with at least one visible item. */
    groups: new Set() as Set<string>,
  },
});

function filterItems() {
  if (!filterState.search) {
    filterState.filtered.count = allItems.value.size;
    // Do nothing, each item will know to show itself because search is empty
    return;
  }

  filterState.filtered.groups = new Set();
  let itemCount = 0;

  // Check which items should be included
  for (const [id, value] of allItems.value) {
    const score = props.filterFunction
      ? props.filterFunction(value, filterState.search)
      : contains(value, filterState.search);
    filterState.filtered.items.set(id, score ? 1 : 0);
    if (score) {
      itemCount++;
    }
  }

  // Check which groups have at least 1 item shown
  for (const [groupId, group] of allGroups.value) {
    for (const itemId of group) {
      if (filterState.filtered.items.get(itemId)! > 0) {
        filterState.filtered.groups.add(groupId);
        break;
      }
    }
  }

  filterState.filtered.count = itemCount;
}

// flush: 'post' so this fires after mounts complete on the tick, so items that only
// mount in response to the search (e.g. a Top Result row) are registered in allItems
// before filterItems runs over them.
watch(() => filterState.search, () => {
  filterItems();
  // Reka-ui's ListboxRoot doesn't auto-move the highlight when the previously
  // highlighted item gets filtered out — match cmdk's behavior by jumping the
  // highlight to the first visible item after every filter pass.
  listboxRef.value?.highlightFirstItem?.();
}, { flush: 'post' });

// Re-filter when the registered item/group set changes without a keystroke, e.g.
// async remote results that mount after their fetch resolves (a separate tick from
// the last search change). filterItems is what adds a group to `filtered.groups`,
// and CommandGroup hides itself while its id is absent from that set — so without
// this pass a late-arriving group stays hidden until the next keystroke. No
// highlight move here: late results must not yank the user's current selection.
watch([() => allItems.value.size, () => allGroups.value.size], () => {
  if (filterState.search) {
    filterItems();
  }
}, { flush: 'post' });

provideCommandContext({
  allItems,
  allGroups,
  filterState,
});
</script>
