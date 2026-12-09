<template>
  <!-- One docs page: where it sits, its title and summary, the copy action,
       the contents where there is no room beside the text, the body, and the
       written pages either side. -->
  <article class="mx-auto w-full max-w-3xl pt-8 pb-20 lg:pt-10">
    <header>
      <!-- On a phone the bar above already says where the page sits, so only
           the page actions stay. -->
      <div class="flex min-h-8 items-center justify-end gap-4 lg:justify-between">
        <Breadcrumb class="max-lg:hidden">
          <BreadcrumbList class="text-13">
            <BreadcrumbItem>
              <BreadcrumbLink asChild>
                <NuxtLink to="/docs">
                  Retest
                </NuxtLink>
              </BreadcrumbLink>
            </BreadcrumbItem>
            <BreadcrumbSeparator />
            <BreadcrumbItem>
              <BreadcrumbPage class="text-muted-foreground">
                {{ page.meta.groupTitle }}
              </BreadcrumbPage>
            </BreadcrumbItem>
          </BreadcrumbList>
        </Breadcrumb>
        <!-- One pill: copy is the main action, the arrow opens the rest. -->
        <ButtonGroup class="shrink-0">
          <DocsCopyPage :markdown="page.markdown" />
          <DocsOpenIn :mdPath="page.meta.mdPath" />
        </ButtonGroup>
      </div>

      <h1 class="display mt-5 text-3xl leading-tight text-balance text-foreground md:text-4xl">
        {{ page.meta.title }}
      </h1>
      <!-- The summary is the page's first paragraph, so it keeps its code and
           links, drawn as the text below draws them. -->
      <div
        v-if="page.lead"
        class="docs-prose"
      >
        <p
          class="mt-3 text-lg leading-relaxed text-pretty text-muted-foreground"
          v-html="page.lead"
        />
      </div>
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

// The page's text is HTML rendered from its markdown, so its code blocks'
// copy buttons and its links into the site are answered here.
async function onContentClick(event: MouseEvent) {
  const target = event.target;
  if (!(target instanceof Element)) return;

  const copyButton = target.closest<HTMLButtonElement>('button[data-copy-code]');
  if (copyButton?.dataset.copyCode !== undefined) {
    const label = copyButton.querySelector('[aria-live]');
    try {
      await navigator.clipboard.writeText(decodeURIComponent(copyButton.dataset.copyCode));
      copyButton.dataset.copied = '';
      if (label) label.textContent = 'Copied';
      window.setTimeout(() => {
        delete copyButton.dataset.copied;
        if (label) label.textContent = 'Copy';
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
