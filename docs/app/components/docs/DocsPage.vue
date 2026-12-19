<template>
  <DocsShell
    v-if="page"
    :groupTitle="page.meta.groupTitle"
    :headings="page.headings"
    :pageTitle="page.meta.title"
  >
    <DocsArticle :page="page" />
  </DocsShell>
</template>

<script setup lang="ts">
import type { DocPageData } from '~~/shared/docs-types';

// One page of the docs, found from the address. The page's data is rendered
// from its markdown file when the site is built (shared/docs-source.ts), and
// this component only finds the page and names it.
const props = defineProps<{ slug: string }>();

const { data: page, error } = await useAsyncData<DocPageData>(
  () => `doc-page:${props.slug}`,
  () => $fetch<DocPageData>('/api/docs-page', { query: { slug: props.slug } }),
  { watch: [() => props.slug] },
);

if (error.value || !page.value) {
  throw createError({ statusCode: 404, statusMessage: 'Page not found', fatal: true });
}

const title = computed(() => (page.value ? `${page.value.meta.title} · Retest docs` : 'Retest docs'));
const description = computed(() => page.value?.meta.description ?? SITE_DESCRIPTION);

// The site-wide template would add " · Retest" after "Retest docs".
useHead({
  titleTemplate: '%s',
  // A docs page is read for minutes, so its dark background is the product's
  // own, a step above the marketing page's black (tailwind.css, `.dark.reading`).
  htmlAttrs: { class: 'reading' },
  link: computed(() => (page.value
    ? [{ rel: 'alternate', type: 'text/markdown', href: page.value.meta.mdPath }]
    : [])),
  script: computed(() => (page.value
    ? [{
        key: 'structured-data',
        type: 'application/ld+json',
        innerHTML: {
          '@context': 'https://schema.org',
          '@type': 'BreadcrumbList',
          'itemListElement': [
            { '@type': 'ListItem', 'position': 1, 'name': 'Retest', 'item': `${SITE_ORIGIN}/docs/getting-started` },
            { '@type': 'ListItem', 'position': 2, 'name': page.value.meta.title, 'item': `${SITE_ORIGIN}${page.value.meta.path}` },
          ],
        },
      }]
    : [])),
});

useSeoMeta({
  title,
  description,
  ogTitle: title,
  ogDescription: description,
  ogType: 'article',
});
</script>
