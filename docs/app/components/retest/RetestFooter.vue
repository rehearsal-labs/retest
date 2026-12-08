<template>
  <footer class="border-t border-border">
    <div class="site-container py-12 md:py-16">
      <div class="flex flex-col gap-10 md:flex-row md:justify-between">
        <div class="max-w-xs">
          <NuxtLink to="/">
            <RetestLogo />
          </NuxtLink>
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
          aria-label="Footer"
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
                v-if="link.external"
                :class="LINK"
                :href="link.to"
                rel="noopener"
                target="_blank"
              >
                {{ link.label }}
              </a>
              <a
                v-else-if="link.raw"
                :class="LINK"
                :href="link.to"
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
        <p>{{ MAKER_NAME }} · v{{ manifest.version }}</p>
        <p>© {{ year }}</p>
      </div>
    </div>
  </footer>
</template>

<script setup lang="ts">
const manifest = useDocsManifest();

const LINK = 'inline-block py-1 text-13 text-muted-foreground transition-colors hover:text-foreground lg:inline lg:py-0';

type FooterLink = { label: string; to: string; external?: boolean; raw?: boolean };

const COLUMNS: FooterLink[][] = [
  [
    { label: 'Docs', to: '/docs' },
    { label: 'llms.txt', to: '/llms.txt', raw: true },
    { label: 'llms-full.txt', to: '/llms-full.txt', raw: true },
  ],
  [
    { label: 'GitHub', to: RETEST_REPOSITORY_URL, external: true },
    { label: 'npm', to: RETEST_NPM_URL, external: true },
    { label: 'Issues', to: RETEST_ISSUES_URL, external: true },
  ],
];

const year = new Date().getFullYear();
</script>
