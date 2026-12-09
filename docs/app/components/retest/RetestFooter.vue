<template>
  <!-- Retest's footer, built the way the site's own is (SiteFooter): the
       top bar's lockup on the left with the licence under it, the links on the right
       in two lists, Retest's own pages and then where else it lives, and the
       company's line along the foot. On a touch screen each link is a line
       and a half tall, so a finger lands on the one it meant. -->
  <footer class="border-t border-border">
    <div class="site-container py-12 md:py-16">
      <div class="flex flex-col gap-10 md:flex-row md:justify-between">
        <div class="max-w-xs">
          <RetestNavLockup />
          <p class="mt-4 text-pretty text-13 leading-relaxed text-muted-foreground">
            Retest is open source under the
            <a
              class="text-foreground underline-offset-4 hover:underline"
              :href="RETEST_LICENCE_URL"
              rel="noopener"
              target="_blank"
            >Apache-2.0 licence</a>.
          </p>
        </div>

        <nav
          aria-label="Retest"
          class="grid grid-cols-2 gap-10 sm:gap-16"
        >
          <ul
            v-for="(links, index) in COLUMNS"
            :key="index"
            class="space-y-1 lg:space-y-2"
          >
            <li
              v-for="link in links"
              :key="link.label"
            >
              <a
                v-if="isExternal(link)"
                :class="LINK"
                :href="link.to"
                rel="noopener"
                target="_blank"
              >
                {{ link.label }}
              </a>
              <NuxtLink
                v-else
                :class="LINK"
                :to="link.to"
              >
                {{ link.label }}
              </NuxtLink>
            </li>
          </ul>
        </nav>
      </div>

      <div
        class="mt-12 flex flex-col gap-1 border-t border-border pt-6 text-13 text-muted-foreground
          sm:flex-row sm:items-center sm:justify-between"
      >
        <p>{{ MAKER_NAME }}</p>
        <p>© {{ year }}</p>
      </div>
    </div>
  </footer>
</template>

<script setup lang="ts">
import type { SiteLink } from '~/utils/site';

const LINK = 'inline-block py-1 text-13 text-muted-foreground transition-colors hover:text-foreground lg:inline lg:py-0';

// Retest's own pages first, then the places it is published, and Rehearsal,
// which makes it.
const COLUMNS: SiteLink[][] = [
  [
    { label: 'Docs', to: '/docs' },
    { label: 'Get started', to: '/docs/start' },
    { label: 'Changelog', to: '/docs/changelog' },
  ],
  [
    { label: 'GitHub', to: RETEST_REPOSITORY_URL },
    { label: 'npm', to: RETEST_NPM_URL },
    { label: 'Entire', to: RETEST_ENTIRE_URL },
    { label: 'Rehearsal', to: 'https://rehearsal.dev' },
  ],
];

function isExternal(link: SiteLink): boolean {
  return link.to.startsWith('https://');
}

const year = new Date().getFullYear();
</script>
