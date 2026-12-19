<template>
  <!-- Retest's top bar, over its own page and over its docs: Rehearsal's
       lockup home to the main site, a hairline, then Retest's own name home to
       this site. The guides, the API reference and changelog are centred on
       the bar itself, the way the site's bar centres its sections (SiteNav), and the
       repository's mark and the theme stand on the right. Like the
       site's bar it is 64px tall, which the docs sidebar stands under, and
       transparent until the page moves under it. Below 768px the centre links
       are in the menu, and on a phone the actions are too. -->
  <header
    class="sticky top-0 z-50 border-b transition-colors duration-200"
    :class="scrolled ? 'border-border bg-background/80 backdrop-blur-md' : 'border-transparent'"
  >
    <div class="site-container relative flex h-16 items-center justify-between gap-4">
      <RetestNavLockup class="relative z-10" nameOnly />

      <nav
        aria-label="Retest"
        class="absolute left-1/2 hidden -translate-x-1/2 items-center gap-1 md:flex"
      >
        <Button
          v-for="item in retestNav"
          :key="item.to"
          asChild
          :class="cn('text-muted-foreground hover:text-foreground', isCurrent(item) && 'text-foreground')"
          size="sm"
          variant="ghost"
        >
          <NuxtLink
            :aria-current="isCurrent(item) ? 'page' : undefined"
            :to="item.to"
          >
            {{ item.label }}
          </NuxtLink>
        </Button>
      </nav>

      <div class="relative z-10 flex items-center gap-2">
        <Button
          aria-label="Retest on GitHub"
          as="a"
          class="hidden text-muted-foreground hover:text-foreground sm:inline-flex"
          :href="RETEST_REPOSITORY_URL"
          rel="noopener"
          size="icon-sm"
          target="_blank"
          variant="ghost"
        >
          <BrandMark aria-hidden="true" class="size-4.5" name="github" />
        </Button>
        <RetestThemeToggle class="hidden sm:inline-flex" />

        <!-- The menu drops over the bar from the top, and its own top row is
             the bar again, so the button that closes it stands where the one
             that opened it was. -->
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
                <RetestNavLockup nameOnly />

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
                Go to the guides, API reference or changelog.
              </SheetDescription>

              <nav
                aria-label="Retest"
                class="border-t border-border py-3"
              >
                <ul class="-mx-3 flex flex-col">
                  <li
                    v-for="item in retestNav"
                    :key="item.to"
                  >
                    <SheetClose asChild>
                      <NuxtLink
                        :aria-current="isCurrent(item) ? 'page' : undefined"
                        class="flex h-12 items-center rounded-md px-3 text-base font-medium text-foreground
                          transition-colors hover:bg-muted"
                        :to="item.to"
                      >
                        {{ item.label }}
                      </NuxtLink>
                    </SheetClose>
                  </li>
                </ul>
              </nav>

              <div class="grid border-t border-border pt-5 pb-6">
                <Button
                  as="a"
                  class="dark:bg-surface-1 dark:hover:bg-surface-2"
                  :href="RETEST_REPOSITORY_URL"
                  rel="noopener"
                  size="lg"
                  target="_blank"
                  variant="outline"
                >
                  <BrandMark aria-hidden="true" class="size-4" name="github" />
                  GitHub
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
import type { SiteLink } from '~/utils/site';
import { MenuIcon, XIcon } from '@lucide/vue';
import { cn } from '~/lib/utils';

const route = useRoute();

const DOCS_ROOT = '/docs';
const REFERENCE_ROOT = '/docs/reference';
const CHANGELOG = '/docs/changelog';

// Guide holds every page of the docs except the reference and the changelog,
// which the bar names on their own; its link leads to the first guide.
function isCurrent(item: SiteLink): boolean {
  const path = route.path.replace(/\/+$/, '');
  if (item.to.startsWith(REFERENCE_ROOT)) return path.startsWith(REFERENCE_ROOT);
  if (item.to === CHANGELOG) return path === CHANGELOG;
  const inDocs = path === DOCS_ROOT || path.startsWith(`${DOCS_ROOT}/`);
  return inDocs && !path.startsWith(REFERENCE_ROOT) && path !== CHANGELOG;
}

const { y } = useWindowScroll();
const scrolled = computed(() => y.value > 8);

const menuOpen = ref(false);

// Every link in the menu leads to another page, the two in its top row
// included, so arriving anywhere closes it.
watch(() => route.path, () => {
  menuOpen.value = false;
});

// A window widened past the point where the links stand in the bar has no
// menu button left to close the menu with.
const wide = useMediaQuery('(min-width: 48rem)');
watch(wide, (isWide) => {
  if (isWide) menuOpen.value = false;
});
</script>
