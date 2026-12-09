<template>
  <DocsPage :slug="slug" />
</template>

<script setup lang="ts">
definePageMeta({
  middleware: [() => prefetchGithubStars()],
});

const route = useRoute();

const slug = computed(() => {
  const value = 'slug' in route.params ? route.params.slug : undefined;
  return (Array.isArray(value) ? value.join('/') : value ?? '').replace(/\/+$/, '');
});
</script>
