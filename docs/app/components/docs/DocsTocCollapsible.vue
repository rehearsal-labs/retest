<template>
  <!-- On this page, folded above the text where there is no room beside it. -->
  <Collapsible
    v-model:open="open"
    class="rounded-xl border border-border"
  >
    <CollapsibleTrigger class="flex h-11 w-full items-center gap-2 px-4 text-left text-sm font-medium text-foreground">
      On this page
      <ChevronDownIcon
        aria-hidden="true"
        :class="cn('ml-auto size-4 text-muted-foreground transition-transform', open && 'rotate-180')"
      />
    </CollapsibleTrigger>
    <CollapsibleContent>
      <ol class="border-t border-border p-2">
        <li
          v-for="heading in headings"
          :key="heading.id"
        >
          <a
            :class="cn(
              'flex rounded-md py-1.5 pr-2 text-sm text-muted-foreground transition-colors hover:bg-muted/60',
              'hover:text-foreground',
              heading.level === 3 ? 'pl-6' : 'pl-2',
            )"
            :href="`#${heading.id}`"
            @click="open = false"
          >
            {{ heading.text }}
          </a>
        </li>
      </ol>
    </CollapsibleContent>
  </Collapsible>
</template>

<script setup lang="ts">
import type { DocHeading } from '~~/shared/docs-types';
import { ChevronDownIcon } from '@lucide/vue';
import { cn } from '~/lib/utils';

defineProps<{ headings: DocHeading[] }>();

const open = ref(false);
</script>
