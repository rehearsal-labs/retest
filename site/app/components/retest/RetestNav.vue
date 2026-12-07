<template>
  <header
    class="sticky top-0 z-50 border-b transition-colors duration-200"
    :class="scrolled ? 'border-border bg-background/85 backdrop-blur-md' : 'border-transparent bg-background/85'"
  >
    <div class="site-container relative flex h-16 items-center justify-between gap-4">
      <div class="relative z-10 flex items-center gap-2.5">
        <NuxtLink
          aria-label="Retest home"
          class="inline-flex rounded-sm transition-opacity hover:opacity-80"
          to="/"
        >
          <RetestLogo />
        </NuxtLink>
        <a
          class="inline-flex h-5 items-center rounded-full border border-border bg-surface-1 px-2 font-mono text-11 text-muted-foreground transition-colors hover:border-border-strong hover:text-foreground"
          :href="RETEST_RELEASES_URL"
          rel="noopener"
          target="_blank"
        >
          v{{ manifest.version }}
        </a>
      </div>

      <nav
        aria-label="Primary"
        class="hidden items-center gap-1 md:flex"
      >
        <Button
          asChild
          :class="cn('text-muted-foreground hover:text-foreground', inDocs && 'text-foreground')"
          size="sm"
          variant="ghost"
        >
          <NuxtLink
            :aria-current="inDocs ? 'page' : undefined"
            to="/docs"
          >
            Docs
          </NuxtLink>
        </Button>
        <Button
          asChild
          class="text-muted-foreground hover:text-foreground"
          size="sm"
          variant="ghost"
        >
          <a href="/llms.txt">
            llms.txt
          </a>
        </Button>
      </nav>

      <div class="relative z-10 flex items-center gap-2">
        <Button
          aria-label="Search docs"
          class="hidden text-muted-foreground hover:text-foreground sm:inline-flex md:hidden"
          size="icon-sm"
          variant="ghost"
          @click="searchOpen = true"
        >
          <SearchIcon aria-hidden="true" />
        </Button>
        <DocsSearchButton
          class="hidden w-48 md:flex"
          @click="searchOpen = true"
        />
        <Button
          as="a"
          class="hidden sm:inline-flex dark:bg-surface-1 dark:hover:bg-surface-2"
          :href="RETEST_REPOSITORY_URL"
          rel="noopener"
          size="sm"
          target="_blank"
          variant="outline"
        >
          GitHub
          <ArrowUpRightIcon aria-hidden="true" class="size-3.5 text-muted-foreground" />
        </Button>
        <RetestThemeToggle class="hidden sm:inline-flex" />

        <Sheet v-model:open="menuOpen">
          <SheetTrigger asChild>
            <Button
              aria-label="Open menu"
              class="-mr-1.5 md:hidden"
              size="icon-sm"
              variant="ghost"
            >
              <MenuIcon aria-hidden="true" />
            </Button>
          </SheetTrigger>

          <SheetContent
            class="gap-0 border-border p-0 motion-reduce:animate-none!"
            hideClose
            overlayClass="bg-background/70 backdrop-blur-sm motion-reduce:animate-none!"
            side="top"
          >
            <div class="site-container">
              <div class="flex h-16 items-center justify-between gap-4">
                <NuxtLink to="/" @click="menuOpen = false">
                  <RetestLogo />
                </NuxtLink>

                <div class="flex items-center gap-1">
                  <RetestThemeToggle />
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
              </div>

              <SheetTitle class="sr-only">
                Menu
              </SheetTitle>
              <SheetDescription class="sr-only">
                Open the documentation, search or repository links.
              </SheetDescription>

              <div class="border-t border-border py-3">
                <DocsSearchButton @click="openSearchFromMenu" />
                <nav aria-label="Primary" class="mt-3">
                  <ul class="-mx-3 flex flex-col">
                    <li>
                      <SheetClose asChild>
                        <NuxtLink
                          class="flex h-11 items-center rounded-md px-3 text-base font-medium text-foreground transition-colors hover:bg-muted"
                          to="/docs"
                        >
                          Docs
                        </NuxtLink>
                      </SheetClose>
                    </li>
                    <li>
                      <SheetClose asChild>
                        <a
                          class="flex h-11 items-center rounded-md px-3 text-base font-medium text-foreground transition-colors hover:bg-muted"
                          href="/llms.txt"
                        >
                          llms.txt
                        </a>
                      </SheetClose>
                    </li>
                  </ul>
                </nav>
              </div>

              <div class="grid border-t border-border pt-4 pb-6">
                <Button
                  as="a"
                  :href="RETEST_REPOSITORY_URL"
                  rel="noopener"
                  size="lg"
                  target="_blank"
                  variant="outline"
                >
                  GitHub
                  <ArrowUpRightIcon aria-hidden="true" class="size-4 text-muted-foreground" />
                </Button>
              </div>
            </div>
          </SheetContent>
        </Sheet>
      </div>
    </div>
  </header>
</template>

<script setup lang="ts">
import { ArrowUpRightIcon, MenuIcon, SearchIcon, XIcon } from '@lucide/vue';
import { cn } from '~/lib/utils';

const route = useRoute();
const manifest = useDocsManifest();
const searchOpen = useDocsSearchOpen();

const inDocs = computed(() => route.path === '/docs' || route.path.startsWith('/docs/'));

const { y } = useWindowScroll();
const scrolled = computed(() => y.value > 8);

const menuOpen = ref(false);

function openSearchFromMenu() {
  menuOpen.value = false;
  searchOpen.value = true;
}

watch(() => route.path, () => {
  menuOpen.value = false;
});

const wide = useMediaQuery('(min-width: 48rem)');
watch(wide, (isWide) => {
  if (isWide) menuOpen.value = false;
});
</script>
