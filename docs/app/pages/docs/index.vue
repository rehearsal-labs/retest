<template>
  <DocsPage
    v-if="manifest.hasIndexPage"
    slug=""
  />
  <DocsShell
    v-else
    pageTitle="Docs"
  >
    <article class="mx-auto w-full max-w-3xl pt-8 pb-20 lg:pt-10">
      <header>
        <p class="eyebrow">
          v{{ manifest.version }}
        </p>
        <h1 class="display mt-3 text-3xl leading-tight text-foreground md:text-4xl">
          Docs
        </h1>
        <p class="mt-3 text-lg leading-relaxed text-pretty text-muted-foreground">
          Guides, trust rules and compatibility for Retest.
        </p>
      </header>

      <div class="mt-10 space-y-10">
        <section
          v-for="section in manifest.sections"
          :key="section.group.id"
        >
          <h2
            v-if="section.group.title"
            class="text-sm font-medium text-muted-foreground"
          >
            {{ section.group.title }}
          </h2>
          <div :class="section.group.title ? 'mt-3 grid gap-3 sm:grid-cols-2' : 'grid gap-3 sm:grid-cols-2'">
            <NuxtLink
              v-for="page in section.pages"
              :key="page.slug"
              class="group flex flex-col rounded-xl border border-border bg-surface-1 p-4 transition-colors hover:border-border-strong hover:bg-surface-2/60"
              :to="page.path"
            >
              <div class="flex items-start justify-between gap-2">
                <component
                  :is="section.group.title ? 'h3' : 'h2'"
                  class="text-sm font-medium text-foreground"
                >
                  {{ page.title }}
                </component>
                <ArrowRightIcon
                  aria-hidden="true"
                  class="mt-0.5 size-3.5 shrink-0 text-muted-foreground transition-transform duration-200 group-hover:translate-x-0.5 group-hover:text-foreground motion-reduce:transition-none"
                />
              </div>
              <p
                v-if="page.description"
                class="mt-1.5 line-clamp-2 text-13 leading-relaxed text-muted-foreground"
              >
                {{ page.description }}
              </p>
            </NuxtLink>
          </div>
        </section>
      </div>
    </article>
  </DocsShell>
</template>

<script setup lang="ts">
import { ArrowRightIcon } from '@lucide/vue';

definePageMeta({
  middleware: [() => prefetchGithubStars()],
});

const manifest = useDocsManifest();

if (!manifest.value.hasIndexPage) {
  useHead({
    titleTemplate: '%s',
    htmlAttrs: { class: 'reading' },
  });
  useSeoMeta({
    title: 'Retest docs',
    description: SITE_DESCRIPTION,
  });
}
</script>
