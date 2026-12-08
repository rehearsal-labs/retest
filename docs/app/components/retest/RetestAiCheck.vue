<template>
  <!-- The AI check as a reader would write it: the test, and what `npx retest
       run` prints when it passes. The question put to the model sits on a
       quiet band, the part of the file this card is about. A pass mark lands
       beside the text check and beside the question once Retest has printed
       the passing test, so the mark comes from the run and not before it.
       The two stand side by side where the card has a whole row; where it
       shares a row, and on a phone, the terminal goes under the code. -->
  <div class="grid min-w-0 flex-1 lg:grid-cols-[minmax(0,1fr)_auto] xl:grid-cols-1 xl:grid-rows-[auto_1fr]">
    <figure class="flex min-w-0 flex-col">
      <figcaption
        class="flex h-10 shrink-0 items-center gap-2 border-b border-border px-5 text-xs text-muted-foreground"
      >
        <FileIcon aria-hidden="true" class="size-3.5 shrink-0" />
        <span class="min-w-0 truncate font-mono">{{ FILE }}</span>
      </figcaption>

      <!-- On a phone the code scrolls sideways rather than wrapping, and the
           lines take the width of the longest, so the band runs under all of
           it. -->
      <code class="block overflow-x-auto py-3 font-mono text-xs leading-6 text-foreground">
        <span class="block w-max min-w-full px-2 md:w-auto">
          <span
            v-for="(line, index) in LINES"
            :key="index"
            class="flex min-h-6 pr-3"
            :class="bandClass(index)"
          >
            <span aria-hidden="true" class="flex h-6 w-5 shrink-0 items-center justify-center">
              <motion.span
                v-if="index === TEXT_CHECK || index === EVALUATE_FROM"
                :animate="passed ? { opacity: 1, scale: 1 } : { opacity: 0, scale: 0.6 }"
                class="flex"
                :initial="false"
                :transition="appear"
              >
                <CheckIcon class="size-3.5 text-mark-pass" :strokeWidth="2.5" />
              </motion.span>
            </span>
            <span class="retest-code-line min-w-0 flex-1 whitespace-pre md:whitespace-pre-wrap md:wrap-break-word"><span
              v-for="(token, position) in line"
              :key="position"
              :class="CODE_TONE_CLASS[token.tone]"
            >{{ token.text }}</span></span>
          </span>
        </span>
      </code>
    </figure>

    <RetestRunOutput
      active
      class="border-t border-border bg-surface-2 lg:w-80 lg:border-t-0 lg:border-l xl:w-auto xl:border-t xl:border-l-0
        dark:bg-background"
      :command="`npx retest run ${FILE}`"
      :lines="OUTPUT"
      @printed="printed = $event"
    />
  </div>
</template>

<script setup lang="ts">
import { CheckIcon, FileIcon } from '@lucide/vue';
import { motion } from 'motion-v';
import { highlight } from '~~/shared/highlight';
import { CODE_TONE_CLASS } from '~/utils/code-tokens';
import { printedLines } from './RetestRunOutput.vue';

const FILE = 'tests/saved-title.retest.ts';

// True of Retest's public API at the version the docs describe
// (plans/retest/docs-rewrite-2026-10-15/promo-copy-v2.md names the files it
// was checked against). The words are the copy's, unchanged. The text check
// says what the page holds; the AI check asks how it looks.
const SOURCE = `import { expect, test } from '@rehearsal-labs/retest'

test('shows the saved title clearly', async ({ page }) => {
  await page.goto('/')
  await page.getByTestId('task-title').fill('Release checklist')
  await page.getByTestId('save-task').click()
  await expect(page.getByTestId('saved-task')).toHaveText('Release checklist')
  await test.evaluate({
    requirement: 'The saved task title "Release checklist" is readable below Save.',
    evidence: { capture: 'screenshot' },
  })
})`;

// What `retest run` prints when the test passes, as Retest's own human
// reporter (src/reporters/human.ts) printed it from the events of a passing
// run with the quick start's config (`web: chrome()`) and one judge,
// validated against Retest's event schema. Its text and spacing are the
// reporter's, unchanged. The times are the example's own illustration, not a
// measured benchmark figure, and the run folder is shortened where the README
// shortens it. The blank line Retest prints before the header and the two
// after the summary are left out.
const OUTPUT_TEXT = `  retest 0.2.0

  tests/saved-title.retest.ts  1 test
  started web=chrome  Chrome 154.0.7195.41
    ✓ shows the saved title clearly  4.6s

  Tests      1 passed
  Checks     1 passed
  AI checks  1 passed
  Time       6.6s
  Output     .retest/runs/…
  Exit       0`;

const OUTPUT = printedLines(OUTPUT_TEXT);
const LINES = highlight(SOURCE, 'typescript');

// The lines the marks and the band belong to, found in the source rather than
// counted, so an edit to the test moves them with it.
const SOURCE_LINES = SOURCE.split('\n');
const TEXT_CHECK = SOURCE_LINES.findIndex(line => line.includes('.toHaveText('));
const EVALUATE_FROM = SOURCE_LINES.findIndex(line => line.includes('test.evaluate('));
const EVALUATE_TO = SOURCE_LINES.findIndex((line, index) => index > EVALUATE_FROM && line.trim() === '})');

/** The printed line that reports the test passed: both checks in it have passed by then. */
const PASSED_LINE = OUTPUT_TEXT.split('\n').findIndex(line => line.startsWith('    ✓'));

const printed = ref(0);
const passed = computed(() => printed.value > PASSED_LINE);

function bandClass(index: number): string {
  if (index < EVALUATE_FROM || index > EVALUATE_TO) return '';
  const edges = [index === EVALUATE_FROM ? 'rounded-t-md' : '', index === EVALUATE_TO ? 'rounded-b-md' : ''];
  return ['bg-surface-2', ...edges].join(' ');
}

// Nothing eases for a reader who asked for less motion; the terminal has
// already printed the whole run for them.
const reducedMotion = usePreferredReducedMotion();
const appear = computed(() => ({ duration: reducedMotion.value === 'reduce' ? 0 : 0.25, ease: 'easeOut' as const }));
</script>

<style scoped>
/* A wrapped row starts four columns in from its line's first column. */
.retest-code-line {
  padding-inline-start: 4ch;
  text-indent: -4ch;
}
</style>
