<template>
  <RetestTerminalLines :lines="lines" />
</template>

<script setup lang="ts">
import { colourCardLine } from './RetestTerminalLines.vue';

// What `npx retest run examples/task.retest.ts` printed for the README's task
// test with Retest 0.7.0, the quick start's config (`web: chrome()`) and
// headless Google Chrome, against tests/fixtures/task-app in its broken mode, which
// drops the last letter of the saved title. The inspect view beside it reads
// this run's folder. The header and the test's line above the card are left
// out; the rest is Retest's text and spacing, unchanged. The page only colours
// it (colourCardLine).
const CARD = `  ✗ examples/task.retest.ts › saves a task  5.3s

    Check failed     toHaveText
    Locator          getByTestId('saved-task')
    Page             "Tasks" at http://127.0.0.1:64042/
    - Expected       "Release checklist"
    + Received       "Release checklis"
    Compared         whole text, zero-width spaces and soft hyphens dropped, ends trimmed, each run of spaces or line breaks read as one space
    Waited           5s for toHaveText, looked 14 times, limit 5s

    examples/task.retest.ts:7:48
      5 │   await page.getByTestId('task-title').fill('Release checklist')
      6 │   await page.getByTestId('save-task').click()
    › 7 │   await expect(page.getByTestId('saved-task')).toHaveText('Release checklist')
      8 │ })

    Screenshot       .retest/runs/2026-12-08T21-05-37.624Z/artifacts/examples-task-retest-ts-sa-2i509v6rzrjac-pupjyt7d4j-web-1fszmh3anyupd-failure.png
    Diagnostics      web: console empty · network 2 requests · .retest/runs/2026-12-08T21-05-37.624Z/diagnostics/examples-task-retest-ts-sa-2i509v6rzrjac-pupjyt7d4j-web-1fszmh3anyupd.jsonl
    Rerun            npx retest run examples/task.retest.ts:3
    Inspect          npx retest inspect .retest/runs/2026-12-08T21-05-37.624Z --test "examples/task.retest.ts > saves a task"

  Tests   1 failed
  Checks  1 failed
  Time    6.4s
  Output  .retest/runs/2026-12-08T21-05-37.624Z
  Exit    1`;

const lines = CARD.split('\n').map(colourCardLine);
</script>
