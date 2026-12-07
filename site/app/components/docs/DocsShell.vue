<template>
  <div class="site-container">
    <div
      class="sticky top-16 z-40 -mx-6 flex h-12 items-center gap-2 border-b border-border bg-background/90 px-6
        backdrop-blur-md md:-mx-8 md:px-8 lg:hidden"
    >
      <Sheet v-model:open="menuOpen">
        <SheetTrigger
          class="-ml-2 flex h-8 min-w-0 flex-1 items-center gap-2 rounded-md px-2 text-left text-13 transition-colors
            hover:bg-muted/60"
        >
          <PanelLeftIcon
            aria-hidden="true"
            class="size-4 shrink-0 text-muted-foreground"
          />
          <span class="sr-only">Docs pages. You are on </span>
          <span class="min-w-0 truncate">
            <template v-if="groupTitle">
              <span class="text-muted-foreground">{{ groupTitle }}</span>
              <span aria-hidden="true" class="px-1.5 text-muted-foreground">/</span>
            </template>
            <span class="text-foreground">{{ pageTitle }}</span>
          </span>
          <ChevronDownIcon
            aria-hidden="true"
            class="size-3.5 shrink-0 text-muted-foreground"
          />
        </SheetTrigger>
        <SheetContent
          class="gap-0 overflow-y-auto p-0 motion-reduce:animate-none!"
          hideClose
          overlayClass="bg-background/70 backdrop-blur-sm motion-reduce:animate-none!"
          side="left"
        >
          <div class="flex h-16 items-center justify-between border-b border-border px-5">
            <SheetTitle class="text-base font-semibold text-foreground">
              Retest docs
            </SheetTitle>
            <SheetDescription class="sr-only">
              Every page of the docs, by group.
            </SheetDescription>
            <SheetClose asChild>
              <Button
                aria-label="Close menu"
                class="-mr-1.5"
                size="icon-sm"
                variant="ghost"
              >
                <XIcon aria-hidden="true" />
              </Button>
            </SheetClose>
          </div>
          <div class="px-5 pt-4 pb-8">
            <DocsSearchButton @click="openSearchFromMenu" />
            <DocsSidebar
              class="mt-6"
              @navigate="menuOpen = false"
            />
          </div>
        </SheetContent>
      </Sheet>

      <Button
        aria-label="Search docs"
        class="-mr-1.5"
        size="icon-sm"
        variant="ghost"
        @click="searchOpen = true"
      >
        <SearchIcon aria-hidden="true" />
      </Button>
    </div>

    <div class="lg:flex lg:gap-10">
      <aside class="hidden w-56 shrink-0 lg:block">
        <div class="sticky top-16 max-h-[calc(100svh-4rem)] overflow-y-auto pt-10 pr-1 pb-10">
          <DocsSearchButton @click="searchOpen = true" />
          <DocsSidebar class="mt-6" />
        </div>
      </aside>

      <div
        id="content"
        class="min-w-0 flex-1 scroll-mt-20 focus:outline-none"
        tabindex="-1"
      >
        <slot />
      </div>

      <aside class="hidden w-48 shrink-0 xl:block">
        <DocsToc :headings="headings" />
      </aside>
    </div>
  </div>
</template>

<script setup lang="ts">
import type { DocHeading } from '~~/shared/docs-types';
import { ChevronDownIcon, PanelLeftIcon, SearchIcon, XIcon } from '@lucide/vue';

withDefaults(defineProps<{
  groupTitle?: string;
  pageTitle: string;
  headings?: DocHeading[];
}>(), {
  groupTitle: undefined,
  headings: () => [],
});

const searchOpen = useDocsSearchOpen();
const menuOpen = ref(false);

function openSearchFromMenu() {
  menuOpen.value = false;
  searchOpen.value = true;
}

const wide = useMediaQuery('(min-width: 64rem)');
watch(wide, (isWide) => {
  if (isWide) menuOpen.value = false;
});
</script>
