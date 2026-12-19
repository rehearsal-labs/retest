<template>
  <NuxtLayout>
    <section
      id="content"
      class="site-container scroll-mt-20 py-20 focus:outline-none md:py-32"
      tabindex="-1"
    >
      <div class="mx-auto max-w-xl text-center">
        <p class="eyebrow">
          {{ isNotFound ? 'Page not found' : 'Something went wrong' }}
        </p>
        <h1 class="display mt-4 text-balance text-4xl leading-tight text-foreground md:text-5xl">
          {{ isNotFound ? 'This page is not here.' : 'This page did not load.' }}
        </h1>
        <p class="mt-5 text-base leading-relaxed text-muted-foreground">
          {{ isNotFound
            ? 'Check the address or open the docs.'
            : 'Try loading the page again.' }}
        </p>
        <div class="mt-8 flex flex-col items-center justify-center gap-3 sm:flex-row">
          <Button as="a" href="/" size="lg">
            Go to the home page
          </Button>
          <Button as="a" href="/docs/getting-started" size="lg" variant="outline">
            Open docs
          </Button>
        </div>
      </div>
    </section>
  </NuxtLayout>
</template>

<script setup lang="ts">
import type { NuxtError } from '#app';

const props = defineProps<{ error?: NuxtError }>();
const isNotFound = computed(() => props.error?.statusCode === 404);

await loadDocsManifest();

useSeoMeta({
  title: () => (isNotFound.value ? 'Page not found' : 'Something went wrong'),
  description: () => (isNotFound.value
    ? 'That page is not on retest.rehearsal.dev.'
    : 'This page did not load.'),
});
</script>
