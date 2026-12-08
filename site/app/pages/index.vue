<template>
  <div
    id="content"
    class="scroll-mt-20 focus:outline-none"
    tabindex="-1"
  >
    <section class="site-container pt-14 pb-16 text-center md:pt-20 md:pb-24">
      <div class="flex justify-center">
        <a
          class="inline-flex h-8 items-center gap-2 rounded-full border border-border bg-surface-1 px-3.5 text-13 text-muted-foreground transition-colors hover:border-border-strong hover:text-foreground"
          :href="RETEST_RELEASES_URL"
          rel="noopener"
          target="_blank"
        >
          <span class="font-mono text-foreground">v{{ manifest.version }}</span>
          <span aria-hidden="true" class="h-3.5 w-px bg-border" />
          <span>Releases on GitHub</span>
          <ArrowUpRightIcon aria-hidden="true" class="size-3.5" />
        </a>
      </div>

      <h1 class="display mx-auto mt-8 max-w-4xl text-balance text-4xl leading-tight text-foreground sm:text-5xl md:mt-10">
        One test across web, mobile and desktop.
      </h1>

      <p class="mx-auto mt-5 max-w-2xl text-pretty text-lg leading-relaxed text-muted-foreground">
        Open-source test runner for browsers, iOS simulators, macOS apps and Electron.
      </p>

      <div class="mt-9 flex flex-col items-center justify-center gap-3 sm:flex-row">
        <Button asChild class="group w-full max-w-xs sm:w-auto" size="lg">
          <NuxtLink :to="firstDocPath">
            Read the docs
            <ArrowRightIcon
              aria-hidden="true"
              class="transition-transform duration-200 ease-out group-hover:translate-x-0.5 motion-reduce:transition-none"
            />
          </NuxtLink>
        </Button>

        <button
          :aria-label="copied ? 'Copied install command' : 'Copy install command'"
          class="flex h-10 w-full max-w-xs items-center justify-between gap-3 rounded-full border border-border bg-surface-2 pr-1.5 pl-4 font-mono text-13 text-foreground transition-colors hover:border-border-strong sm:w-auto sm:max-w-none sm:text-sm"
          type="button"
          @click="copy(INSTALL_COMMAND)"
        >
          <code class="truncate">{{ INSTALL_COMMAND }}</code>
          <span class="flex size-7 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground">
            <CheckIcon v-if="copied" aria-hidden="true" class="size-3.5" />
            <CopyIcon v-else aria-hidden="true" class="size-3.5" />
          </span>
        </button>
      </div>

      <p class="mt-5 flex flex-wrap items-center justify-center gap-x-2 gap-y-1 text-13 text-muted-foreground">
        <a
          class="underline-offset-4 transition-colors hover:text-foreground hover:underline"
          :href="RETEST_LICENCE_URL"
          rel="noopener"
          target="_blank"
        >Apache-2.0</a>
        <span aria-hidden="true">·</span>
        <span>Node.js {{ nodeVersion }}+</span>
        <span aria-hidden="true">·</span>
        <span>Playwright {{ playwrightVersion }}</span>
        <span aria-hidden="true">·</span>
        <a
          class="font-mono underline-offset-4 transition-colors hover:text-foreground hover:underline"
          href="/llms.txt"
        >llms.txt</a>
      </p>
    </section>

    <section class="border-t border-border py-16 md:py-20">
      <div class="site-container space-y-12">
        <div
          v-for="section in manifest.sections"
          :key="section.group.id"
        >
          <h2
            v-if="section.group.title"
            class="text-sm font-medium text-muted-foreground"
          >
            {{ section.group.title }}
          </h2>
          <div :class="section.group.title ? 'mt-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-3' : 'grid gap-4 sm:grid-cols-2 lg:grid-cols-3'">
            <NuxtLink
              v-for="page in section.pages"
              :key="page.slug"
              class="group flex flex-col rounded-xl border border-border bg-surface-1 p-5 transition-colors hover:border-border-strong hover:bg-surface-2/60"
              :to="page.path"
            >
              <div class="flex items-start justify-between gap-3">
                <component
                  :is="section.group.title ? 'h3' : 'h2'"
                  class="text-base font-medium text-foreground"
                >
                  {{ page.title }}
                </component>
                <ArrowRightIcon
                  aria-hidden="true"
                  class="mt-1 size-4 shrink-0 text-muted-foreground transition-transform duration-200 group-hover:translate-x-0.5 group-hover:text-foreground motion-reduce:transition-none"
                />
              </div>
              <p
                v-if="page.description"
                class="mt-2 line-clamp-2 text-sm leading-relaxed text-muted-foreground"
              >
                {{ page.description }}
              </p>
            </NuxtLink>
          </div>
        </div>
      </div>
    </section>
  </div>
</template>

<script setup lang="ts">
import { ArrowRightIcon, ArrowUpRightIcon, CheckIcon, CopyIcon } from '@lucide/vue';

const INSTALL_COMMAND = 'npx @rehearsal-labs/retest init';
const { nodeVersion, playwrightVersion } = useRuntimeConfig().public;
const manifest = useDocsManifest();
const firstDocPath = computed(() => manifest.value.pages[0]?.path ?? '/docs');
const { copy, copied } = useClipboard({ copiedDuring: 1600, legacy: true });

const TITLE = 'Retest: one test across web, mobile and desktop';

useHead({ titleTemplate: '%s' });
useSeoMeta({
  title: TITLE,
  description: SITE_DESCRIPTION,
  ogTitle: TITLE,
  ogDescription: SITE_DESCRIPTION,
  ogType: 'website',
});
</script>
