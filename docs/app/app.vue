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
  // The shared picture for every page: Retest's lockup and the opening's
  // heading, 2:1 at twice the 1280 by 640 that link previews draw.
  ogImage: `${SITE_ORIGIN}/og.png`,
  ogImageWidth: 2560,
  ogImageHeight: 1280,
  ogImageAlt: 'Retest: the test verification engine for AI coding agents',
  twitterCard: 'summary_large_image',
});
</script>
