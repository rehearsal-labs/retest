<template>
  <nav
    v-if="headings.length"
    aria-label="On this page"
    class="sticky top-16 max-h-[calc(100svh-4rem)] overflow-y-auto pt-10 pb-10"
  >
    <p class="eyebrow">
      On this page
    </p>
    <ol class="mt-4 border-l border-border">
      <li
        v-for="heading in headings"
        :key="heading.id"
      >
        <a
          :aria-current="activeId === heading.id ? 'location' : undefined"
          :class="cn(
            '-ml-px block border-l py-1 text-13 leading-5 transition-colors',
            heading.level === 3 ? 'pl-7' : 'pl-4',
            activeId === heading.id
              ? 'border-foreground text-foreground'
              : 'border-transparent text-muted-foreground hover:text-foreground',
          )"
          :href="`#${heading.id}`"
        >
          {{ heading.text }}
        </a>
      </li>
    </ol>
  </nav>
</template>

<script setup lang="ts">
import type { DocHeading } from '~~/shared/docs-types';
import { cn } from '~/lib/utils';

const props = defineProps<{ headings: DocHeading[] }>();

const READING_LINE = 120;
const activeId = ref<string | undefined>(undefined);

function findActiveHeading(): string | undefined {
  const atBottom = window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 4;
  if (atBottom) return props.headings.at(-1)?.id;

  let current: string | undefined;
  for (const heading of props.headings) {
    const element = document.getElementById(heading.id);
    if (!element || element.getBoundingClientRect().top > READING_LINE) break;
    current = heading.id;
  }
  return current;
}

const { y } = useWindowScroll();
watchThrottled(y, () => {
  activeId.value = findActiveHeading();
}, { throttle: 80, trailing: true });

watch(() => props.headings, () => nextTick(() => {
  activeId.value = findActiveHeading();
}));

onMounted(() => {
  activeId.value = findActiveHeading();
});
</script>
