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
                <NuxtLink to="/docs/getting-started">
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
      ref="content"
      class="docs-prose mt-10"
      @click="onContentClick"
      @keydown="onContentKeydown"
      v-html="page.html"
    />

    <!-- The home page's install pill, wherever the text drew one, and the
         home page's line when the browser refuses a copy. -->
    <Teleport
      v-for="pill in pills"
      :key="pill.key"
      :to="pill.target"
    >
      <RetestInstallCommand
        class="w-fit max-w-full"
        :commands="pill.commands"
        fitted
        @failed="pill.failed = true"
      />
      <p
        v-if="pill.failed"
        class="mt-3 text-13 text-mark-fail-text"
        role="status"
      >
        Could not copy. Select the text to copy it.
      </p>
    </Teleport>

    <DocsPager
      class="mt-16"
      :next="page.next"
      :previous="page.previous"
    />
  </article>
</template>

<script setup lang="ts">
import type { DocPageData } from '~~/shared/docs-types';

const props = defineProps<{ page: DocPageData }>();

const content = useTemplateRef<HTMLDivElement>('content');

// The reader's package manager is the one the home page's install pill keeps:
// the same shared state while they move between pages, and the same stored
// value for the next visit. Storage is read after the page mounts, so
// hydration shows the first tab, as the prerendered page does.
const SYNC = 'package-manager';
const choices = useState<Record<string, string>>('docs-tab-choices', () => ({}));
const remembered = useLocalStorage(`rehearsal-docs-tabs-${SYNC}`, '', {
  initOnMounted: true,
  writeDefaults: false,
});
const chosenManager = computed(() => choices.value[SYNC] || remembered.value);

function choose(manager: string) {
  choices.value = { ...choices.value, [SYNC]: manager };
  remembered.value = manager;
}

// Shows one manager in a group of tabs, or its first where the group has none
// by that name: the tab, its copy button and its panel.
function showTab(group: Element, manager: string): HTMLElement | undefined {
  const tabs = [...group.querySelectorAll<HTMLElement>('[role="tab"]')];
  const shown = (tabs.find(tab => tab.dataset.tab === manager) ?? tabs[0])?.dataset.tab;
  for (const part of group.querySelectorAll<HTMLElement>('[data-tab]')) {
    const on = part.dataset.tab === shown;
    if (part.getAttribute('role') === 'tab') {
      part.setAttribute('aria-selected', String(on));
      part.tabIndex = on ? 0 : -1;
    }
    else {
      part.hidden = !on;
    }
  }
  return tabs.find(tab => tab.dataset.tab === shown);
}

function showChosen() {
  if (!chosenManager.value) return;
  for (const group of content.value?.querySelectorAll('[data-tabs]') ?? []) showTab(group, chosenManager.value);
}

onMounted(showChosen);
watch([chosenManager, () => props.page.html], showChosen, { flush: 'post' });

// The text draws each install pill with its commands (docs-source.ts), and the
// real pill takes the drawing's place once the page mounts. New text is new
// elements, so the pills are found again under new keys whenever it changes.
type Pill = { key: string; target: HTMLElement; commands: [string, ...string[]]; failed: boolean };
const pills = ref<Pill[]>([]);
let pillRound = 0;

function isCommands(value: unknown): value is [string, ...string[]] {
  return Array.isArray(value) && value.length > 0 && value.every(command => typeof command === 'string');
}

function mountPills() {
  pillRound += 1;
  const targets = [...(content.value?.querySelectorAll<HTMLElement>('[data-install-commands]') ?? [])];
  pills.value = targets.flatMap((target, index) => {
    const commands: unknown = JSON.parse(target.dataset.installCommands ?? '[]');
    if (!isCommands(commands)) return [];
    target.replaceChildren();
    return [{ key: `${pillRound}-${index}`, target, commands, failed: false }];
  });
}

onMounted(mountPills);
watch(() => props.page.html, mountPills, { flush: 'post' });

// The arrow keys, Home and End move along a group's tabs, as a tab list does.
function onContentKeydown(event: KeyboardEvent) {
  const target = event.target;
  if (!(target instanceof HTMLElement) || target.getAttribute('role') !== 'tab') return;
  const tabs = [...(target.closest('[role="tablist"]')?.querySelectorAll<HTMLElement>('[role="tab"]') ?? [])];
  const index = tabs.indexOf(target);
  const moves: Record<string, number> = { ArrowRight: index + 1, ArrowLeft: index - 1, Home: 0, End: tabs.length - 1 };
  const move = moves[event.key];
  if (move === undefined) return;
  event.preventDefault();
  const next = tabs[(move + tabs.length) % tabs.length];
  const group = target.closest('[data-tabs]');
  if (!next?.dataset.tab || !group) return;
  showTab(group, next.dataset.tab)?.focus();
  choose(next.dataset.tab);
}

// The page's text is HTML rendered from its markdown, so its code blocks'
// copy buttons, its tabs and its links into the site are answered here.
async function onContentClick(event: MouseEvent) {
  const target = event.target;
  if (!(target instanceof Element)) return;

  const tab = target.closest<HTMLElement>('[role="tab"][data-tab]');
  if (tab?.dataset.tab) {
    choose(tab.dataset.tab);
    return;
  }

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
