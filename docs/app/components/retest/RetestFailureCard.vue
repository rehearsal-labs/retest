<template>
  <RetestTerminalLines :lines="lines" />
</template>

<script setup lang="ts">
import { colourCardLine } from './RetestTerminalLines.vue';

// What `retest run` prints for the README's failing task run: the app drops
// the last letter of the saved title. Retest's own human reporter printed it
// from that run's events, which the inspect view beside it reads too, so the
// three views of the failure are one run. Its text and spacing are Retest's,
// unchanged except where 0.7.0 prints differently: the longer Compared line
// and no Scope line. The page only colours it (colourCardLine).
const CARD = `  ✗ examples/task.retest.ts › saves a task  5.4s

    Check failed     toHaveText
    Locator          getByTestId('saved-task')
    Page             "Tasks" at http://127.0.0.1:50535/
    - Expected       "Release checklist"
    + Received       "Release checklis"
    Compared         whole text, zero-width spaces and soft hyphens dropped, ends trimmed, each run of spaces or line breaks read as one space
    Waited           5s for toHaveText, looked 14 times, limit 5s

    examples/task.retest.ts:7:48
      5 │   await page.getByTestId('task-title').fill('Release checklist')
      6 │   await page.getByTestId('save-task').click()
    › 7 │   await expect(page.getByTestId('saved-task')).toHaveText('Release checklist')
      8 │ })

    Screenshot       .retest/runs/2026-10-15T09-15-00.000Z/artifacts/saves-a-task-failure.png
    Diagnostics      page: console empty · network 2 requests · .retest/runs/2026-10-15T09-15-00.000Z/diagnostics/m4t8k2q9vx-page.jsonl
    Rerun            npx retest run examples/task.retest.ts:3 --browser "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --base-url http://127.0.0.1:50535
    Inspect          npx retest inspect .retest/runs/2026-10-15T09-15-00.000Z --test "examples/task.retest.ts > saves a task"

  Tests   1 failed
  Checks  1 failed
  Time    7.4s
  Output  .retest/runs/2026-10-15T09-15-00.000Z
  Exit    1`;

const lines = CARD.split('\n').map(colourCardLine);
</script>
