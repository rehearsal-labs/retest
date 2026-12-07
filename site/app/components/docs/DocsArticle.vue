<template>
  <article class="mx-auto w-full max-w-3xl pt-8 pb-20 lg:pt-10">
    <header>
      <div class="flex min-h-8 items-center justify-end gap-4 lg:justify-between">
        <nav aria-label="Breadcrumb" class="max-lg:hidden">
          <ol class="flex items-center gap-1.5 text-13 text-muted-foreground">
            <li>
              <NuxtLink class="transition-colors hover:text-foreground" to="/docs">
                Docs
              </NuxtLink>
            </li>
            <template v-if="page.meta.groupTitle">
              <li aria-hidden="true">/</li>
              <li>{{ page.meta.groupTitle }}</li>
            </template>
          </ol>
        </nav>

        <div class="flex shrink-0 items-center gap-2">
          <a
            class="inline-flex h-8 items-center rounded-full border border-border px-3 font-mono text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            :href="page.meta.mdPath"
          >
            .md
          </a>
          <DocsCopyPage :mdPath="page.meta.mdPath" />
        </div>
      </div>

      <h1 class="display mt-5 text-3xl leading-tight text-balance text-foreground md:text-4xl">
        {{ page.meta.title }}
      </h1>
    </header>

    <DocsTocCollapsible
      v-if="page.headings.length"
      class="mt-8 xl:hidden"
      :headings="page.headings"
    />

    <div
      class="docs-prose mt-10"
      @click="onContentClick"
      v-html="page.html"
    />

    <DocsPager
      class="mt-16"
      :next="page.next"
      :previous="page.previous"
    />
  </article>
</template>

<script setup lang="ts">
import type { DocPageData } from '~~/shared/docs-types';

defineProps<{ page: DocPageData }>();

async function onContentClick(event: MouseEvent) {
  const target = event.target;
  if (!(target instanceof Element)) return;

  const copyButton = target.closest<HTMLButtonElement>('button[data-copy-code]');
  if (copyButton?.dataset.copyCode !== undefined) {
    try {
      await navigator.clipboard.writeText(decodeURIComponent(copyButton.dataset.copyCode));
      copyButton.textContent = 'Copied';
      window.setTimeout(() => {
        copyButton.textContent = 'Copy';
      }, 1600);
    }
    catch {
      // Clipboard may be unavailable in restricted contexts.
    }
    return;
  }

  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
  const anchor = target.closest<HTMLAnchorElement>('a[href]');
  if (!anchor) return;
  const href = anchor.getAttribute('href') ?? '';
  if (!href.startsWith('/') || href.endsWith('.md')) return;
  event.preventDefault();
  await navigateTo(href);
}
</script>
