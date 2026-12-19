<template>
  <!-- Every group and page, in reading order. A page that is being written is
       listed like any other: the page itself says so. The group labels stand at
       the column's edge and the pages sit in under them, each a rounded row
       with its own padding, so the highlight never meets the edge. -->
  <nav aria-label="Retest">
    <div
      v-for="section in manifest.sections"
      :key="section.group.id"
      class="mt-6 first:mt-0"
    >
      <p class="text-xs font-medium text-muted-foreground">
        {{ section.group.title }}
      </p>
      <ul class="mt-1.5 flex flex-col gap-0.5 pl-2">
        <li
          v-for="page in section.pages"
          :key="page.slug"
        >
          <NuxtLink
            :aria-current="isCurrent(page.path) ? 'page' : undefined"
            :class="cn(
              'flex min-h-8 items-center rounded-md px-2.5 py-1.5 text-sm leading-5 transition-colors',
              isCurrent(page.path)
                ? 'bg-muted font-medium text-foreground'
                : 'text-foreground/70 hover:bg-muted/60 hover:text-foreground',
            )"
            :to="page.path"
            @click="emit('navigate')"
          >
            {{ page.title }}
          </NuxtLink>
        </li>
      </ul>
    </div>

    <!-- The way back to the docs this site sits beside, as quiet as the line
         under it. -->
    <NuxtLink
      class="mt-8 flex items-center gap-2 text-xs text-muted-foreground transition-colors hover:text-foreground"
      to="https://rehearsal.dev/docs"
      @click="emit('navigate')"
    >
      <ArrowLeftIcon
        aria-hidden="true"
        class="size-3.5"
      />
      Rehearsal docs
    </NuxtLink>

    <!-- For people who hand the docs to a coding agent. -->
    <a
      class="mt-3 flex items-center gap-2 font-mono text-xs text-muted-foreground transition-colors hover:text-foreground"
      href="/llms.txt"
    >
      <FileTextIcon
        aria-hidden="true"
        class="size-3.5"
      />
      llms.txt
    </a>

    <!-- The version these pages describe, and what changed in it. -->
    <NuxtLink
      class="mt-3 flex items-center gap-2 font-mono text-xs text-muted-foreground transition-colors hover:text-foreground"
      to="/docs/changelog"
      @click="emit('navigate')"
    >
      <TagIcon
        aria-hidden="true"
        class="size-3.5"
      />
      v{{ manifest.version }}
    </NuxtLink>
  </nav>
</template>

<script setup lang="ts">
import { ArrowLeftIcon, FileTextIcon, TagIcon } from '@lucide/vue';
import { cn } from '~/lib/utils';

const emit = defineEmits<{ navigate: [] }>();

const route = useRoute();
const manifest = useDocsManifest();

function isCurrent(path: string): boolean {
  return route.path.replace(/\/+$/, '') === path;
}
</script>
