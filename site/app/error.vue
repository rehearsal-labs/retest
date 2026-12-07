<template>
  <div class="flex min-h-screen flex-col bg-background text-foreground">
    <RetestNav />
    <main class="flex-1">
      <section class="site-container py-20 md:py-32">
        <div class="mx-auto max-w-xl text-center">
          <p class="eyebrow">
            {{ error?.statusCode === 404 ? 'Page not found' : 'Something went wrong' }}
          </p>
          <h1 class="display mt-4 text-balance text-4xl leading-tight text-foreground md:text-5xl">
            {{ error?.statusCode === 404 ? 'This page is not here.' : 'This page did not load.' }}
          </h1>
          <p class="mt-5 text-base leading-relaxed text-muted-foreground">
            {{ error?.statusCode === 404
              ? 'Check the address or open the documentation.'
              : 'Try loading the page again.' }}
          </p>
          <div class="mt-8 flex flex-col items-center justify-center gap-3 sm:flex-row">
            <Button as="a" href="/" size="lg">
              Go to the home page
            </Button>
            <Button as="a" href="/docs" size="lg" variant="outline">
              Open docs
            </Button>
          </div>
        </div>
      </section>
    </main>
    <RetestFooter />
  </div>
</template>

<script setup lang="ts">
import type { NuxtError } from '#app';

await loadDocsManifest();

defineProps<{ error?: NuxtError }>();

useSeoMeta({
  title: 'Page not found',
  description: 'That page is not on retest.rehearsal.dev.',
});
</script>
