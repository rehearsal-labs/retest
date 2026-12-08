<template>
  <NuxtLayout>
    <NuxtPage />
  </NuxtLayout>
</template>

<script setup lang="ts">
await loadDocsManifest();

const route = useRoute();
const canonical = computed(() => canonicalUrl(route.path));

useHead({
  titleTemplate: pageTitle,
  link: [{ rel: 'canonical', href: canonical }],
});

useSeoMeta({
  robots: 'index, follow',
  themeColor: [
    { content: THEME_COLOURS.light, media: '(prefers-color-scheme: light)' },
    { content: THEME_COLOURS.dark, media: '(prefers-color-scheme: dark)' },
  ],
  ogSiteName: SITE_NAME,
  ogType: 'website',
  ogLocale: 'en_US',
  ogUrl: canonical,
});
</script>
