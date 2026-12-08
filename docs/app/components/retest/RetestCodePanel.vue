<template>
  <!-- One window: the two tests as tabs across its top, each test on the left
       and on the right what `npx retest run` prints when it passes. Every tab
       is in the prerendered page; the one not chosen lies over the chosen one,
       hidden, so the window is as tall as the test it shows and grows or
       shrinks to the next one when the tab changes. The two stand side by
       side only where the window has its full width; narrower, the terminal
       goes under the code. -->
  <Tabs
    v-model="active"
    class="gap-0 overflow-hidden rounded-xl border border-border bg-background text-left shadow-sm dark:bg-surface-1"
  >
    <div class="flex h-12 items-center border-b border-border px-2">
      <TabsList>
        <TabsTrigger
          v-for="sample in SAMPLES"
          :key="sample.key"
          class="px-3"
          :value="sample.key"
        >
          {{ sample.label }}
        </TabsTrigger>
      </TabsList>
    </div>

    <RetestTabFrame>
      <TabsContent
        v-for="sample in SAMPLES"
        :key="sample.key"
        class="grid min-w-0 focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset
          data-[state=inactive]:invisible data-[state=inactive]:absolute data-[state=inactive]:inset-x-0
          data-[state=inactive]:top-0 xl:grid-cols-[minmax(0,1fr)_auto]"
        forceMount
        :value="sample.key"
      >
        <figure class="flex min-w-0 flex-col">
          <figcaption
            class="flex h-10 shrink-0 items-center gap-2 border-b border-border pr-2 pl-5 text-xs text-muted-foreground"
          >
            <FileIcon aria-hidden="true" class="size-3.5 shrink-0" />
            <span class="min-w-0 flex-1 truncate font-mono">{{ sample.file }}</span>
            <Button
              :aria-label="copied === sample.key ? 'Copied' : 'Copy test'"
              class="text-muted-foreground hover:text-foreground"
              size="2xs"
              variant="ghost"
              @click="copy(sample)"
            >
              <CheckIcon v-if="copied === sample.key" class="text-mark-pass" />
              <CopyIcon v-else />
              <span aria-live="polite">{{ copied === sample.key ? 'Copied' : 'Copy test' }}</span>
            </Button>
          </figcaption>
          <!-- From a tablet up, a line longer than the code's part of the
               window wraps between words, as the stage's own strip does, and
               goes on a step in from where it started, so the test is read
               whole and a wrapped row never reads as a new line. A phone has
               room for too little of a line to wrap it cleanly, so there the
               code scrolls sideways, as code does in the docs. -->
          <pre
            class="overflow-x-auto px-5 py-4 font-mono text-13 leading-6 whitespace-pre text-foreground
              md:whitespace-pre-wrap md:wrap-break-word"
          ><code><span
            v-for="(line, index) in sample.lines"
            :key="index"
            class="retest-code-line block min-h-6"
          ><span
            v-for="(token, position) in line"
            :key="position"
            :class="CODE_TONE_CLASS[token.tone]"
          >{{ token.text }}</span></span></code></pre>
          <p
            v-if="failed === sample.key"
            class="px-5 pb-4 text-13 text-mark-fail-text"
            role="status"
          >
            Could not copy. Select the text to copy it.
          </p>
        </figure>

        <RetestRunOutput
          :active="active === sample.key"
          class="border-t border-border bg-surface-2 xl:w-96 xl:border-t-0 xl:border-l dark:bg-background"
          :command="`npx retest run ${sample.file}`"
          :lines="sample.output"
        />
      </TabsContent>
    </RetestTabFrame>
  </Tabs>
</template>

<script setup lang="ts">
import type { PrintedLine } from './RetestRunOutput.vue';
import type { CodeToken } from '~~/shared/highlight';
import { CheckIcon, CopyIcon, FileIcon } from '@lucide/vue';
import { highlight } from '~~/shared/highlight';
import { CODE_TONE_CLASS } from '~/utils/code-tokens';
import { STAGE_FILE, STAGE_OUTPUT, STAGE_SOURCE } from '~/utils/retest-stage';
import { printedLines } from './RetestRunOutput.vue';

type Sample = {
  key: string;
  label: string;
  file: string;
  source: string;
  output: PrintedLine[];
};

// The test the stage plays is the stage's own (utils/retest-stage.ts), so the
// window shows the very run the opening drew. The browser test is true of
// Retest's public API at the version the docs describe
// (plans/retest/docs-rewrite-2026-10-15/promo-copy-v2.md names the files it
// was checked against), its words the copy's, unchanged.
const WEB_TEST = `import { expect, test } from '@rehearsal-labs/retest'

test('saves a task', async ({ page }) => {
  await page.goto('/')
  await page.getByTestId('task-title').fill('Release checklist')
  await page.getByTestId('save-task').click()
  await expect(page.getByTestId('saved-task')).toHaveText('Release checklist')
})`;

// What `retest run` prints when the browser test passes, as Retest's own
// human reporter (src/reporters/human.ts) printed it from the events of a
// passing run with the quick start's config (`web: chrome()`), validated
// against Retest's event schema. Its text and spacing are the reporter's,
// unchanged. The time is the example's own illustration, not a measured
// benchmark figure, and the run folder is shortened where the README shortens
// it. The blank line Retest prints before the header and the two after the
// summary are left out.
const WEB_OUTPUT = `  retest 0.2.0

  tests/task.retest.ts  1 test
  started web=chrome  Chrome 154.0.7195.41
    ✓ saves a task  812 ms

  Tests   1 passed
  Checks  1 passed
  Time    2.4s
  Output  .retest/runs/…
  Exit    0`;

const SAMPLES: (Sample & { lines: CodeToken[][] })[] = ([
  {
    key: 'across-apps',
    label: 'Across apps',
    file: STAGE_FILE,
    source: STAGE_SOURCE,
    output: printedLines(STAGE_OUTPUT),
  },
  {
    key: 'one-browser',
    label: 'One browser',
    file: 'tests/task.retest.ts',
    source: WEB_TEST,
    output: printedLines(WEB_OUTPUT),
  },
] satisfies Sample[]).map(sample => ({ ...sample, lines: highlight(sample.source, 'typescript') }));

/** How long a tab says it copied before it goes back. */
const COPIED_MS = 1600;

const active = ref('across-apps');
const copied = ref<string | null>(null);
const failed = ref<string | null>(null);
const { start: settle } = useTimeoutFn(() => {
  copied.value = null;
}, COPIED_MS, { immediate: false });

// The clipboard is asked directly rather than through a fallback, so a copy
// the browser refuses is known and the reader is told.
async function copy(sample: Sample) {
  try {
    await navigator.clipboard.writeText(sample.source);
    failed.value = null;
    copied.value = sample.key;
    settle();
  }
  catch {
    copied.value = null;
    failed.value = sample.key;
  }
}
</script>

<style scoped>
/* A wrapped row starts four columns in from its line's first column. */
.retest-code-line {
  padding-inline-start: 4ch;
  text-indent: -4ch;
}
</style>
