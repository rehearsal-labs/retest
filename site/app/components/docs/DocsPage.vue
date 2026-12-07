<template>
  <DocsShell
    v-if="page"
    :groupTitle="page.meta.groupTitle"
    :headings="page.headings"
    :pageTitle="page.meta.navTitle ?? page.meta.title"
  >
    <DocsArticle :page="page" />
  </DocsShell>
</template>

<script setup lang="ts">
import type { DocPageData } from '~~/shared/docs-types';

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

useHead({
  titleTemplate: '%s',
  htmlAttrs: { class: 'reading' },
  link: computed(() => (page.value
    ? [{ rel: 'alternate', type: 'text/markdown', href: page.value.meta.mdPath }]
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
