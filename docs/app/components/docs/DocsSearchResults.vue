<template>
  <!-- The inside of the search: the field, then either every written page of
       the reader's site by group or the sections that match, each with the
       words around the match. -->
  <CommandInput placeholder="Search docs" />

  <CommandList class="max-h-96 p-1.5">
    <CommandEmpty class="py-10 text-muted-foreground">
      Nothing in the docs matches "{{ query }}".
    </CommandEmpty>

    <template v-if="query">
      <CommandItem
        v-for="result in results"
        :key="result.to"
        :class="ROW_CLASS"
        :value="result.to"
      >
        <HashIcon
          v-if="result.heading"
          aria-hidden="true"
          class="mt-0.5"
        />
        <FileTextIcon
          v-else
          aria-hidden="true"
          class="mt-0.5"
        />
        <span class="min-w-0 flex-1">
          <span class="block truncate text-foreground">
            {{ result.heading ?? result.pageTitle }}
            <span class="text-muted-foreground">
              · {{ result.heading ? result.pageTitle : result.groupTitle }}
            </span>
          </span>
          <span class="mt-0.5 line-clamp-2 text-13 text-muted-foreground">
            <template
              v-for="(part, index) in result.snippet"
              :key="index"
            >
              <mark v-if="part.match" class="bg-transparent font-medium text-foreground">{{ part.text }}</mark>
              <span v-else>{{ part.text }}</span>
            </template>
          </span>
        </span>
      </CommandItem>
    </template>

    <template v-else>
      <CommandGroup
        v-for="section in manifest.sections"
        :key="section.group.id"
        :heading="section.group.title"
      >
        <CommandItem
          v-for="page in section.pages"
          :key="page.slug"
          :class="ROW_CLASS"
          :value="page.path"
        >
          <FileTextIcon
            aria-hidden="true"
            class="mt-0.5"
          />
          <span class="min-w-0 flex-1 truncate text-foreground">{{ page.title }}</span>
        </CommandItem>
      </CommandGroup>
    </template>
  </CommandList>

  <!-- Key hints, where there is a keyboard to press them on. -->
  <div
    class="flex items-center gap-4 border-t border-border px-3 py-2 text-xs text-muted-foreground
      pointer-coarse:hidden"
  >
    <span class="flex items-center gap-1.5">
      <Kbd>↑</Kbd><Kbd>↓</Kbd> to move
    </span>
    <span class="flex items-center gap-1.5">
      <Kbd>Enter</Kbd> to open
    </span>
    <span class="ml-auto flex items-center gap-1.5">
      <Kbd>Esc</Kbd> to close
    </span>
  </div>
</template>

<script setup lang="ts">
import type { SearchSection } from '~~/shared/docs-types';
import { FileTextIcon, HashIcon } from '@lucide/vue';
import { useCommand } from '~/components/ui/command';
import { searchDocSections } from '~/utils/search';

// Rows start at the top so a two-line result keeps its mark by its first line.
const ROW_CLASS = 'items-start gap-3 rounded-lg px-2.5 py-2';

const { filterState } = useCommand();
const manifest = useDocsManifest();

// The sections to search are built with the site (shared/docs-source.ts) and
// read once, the first time the search opens.
const index = useState<SearchSection[] | null>('docs-search-index', () => null);

onMounted(async () => {
  if (index.value !== null) return;
  try {
    index.value = await $fetch<SearchSection[]>('/search-index.json');
  }
  catch {
    index.value = [];
  }
});

const query = computed(() => filterState.search.trim());
const results = computed(() => searchDocSections(index.value ?? [], query.value));
</script>
