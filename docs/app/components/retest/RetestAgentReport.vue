<template>
  <RetestTerminalLines :lines="lines" />
</template>

<script setup lang="ts">
import type { TerminalSegment } from './RetestTerminalLines.vue';
import { colourAgentLine } from './RetestTerminalLines.vue';

// The card's test run again with `--agent`, as Retest 0.7.0 reports it to a
// coding agent, printed whole. Its times and run folder are that second run's.
// It ends with two commands: one reads the run, one runs the failing test
// again with `--keep`.
const REPORT = `retest: 1 failed (1) in 6.4s, exit 1
fail examples/task.retest.ts:7 saves a task
  check_failed toHaveText getByTestId('saved-task')
  expected "Release checklist" received "Release checklis" waited 5002ms for toHaveText, looked 14 times, limit 5000ms
  compared whole text, zero-width spaces and soft hyphens dropped, ends trimmed, each run of spaces or line breaks read as one space
  screenshot .retest/runs/2026-12-08T21-05-56.418Z/artifacts/examples-task-retest-ts-sa-2i509v6rzrjac-p3a2vxy8bi-web-1fszmh3anyupd-failure.png
  diagnostics web: console empty · network 2 requests · .retest/runs/2026-12-08T21-05-56.418Z/diagnostics/examples-task-retest-ts-sa-2i509v6rzrjac-p3a2vxy8bi-web-1fszmh3anyupd.jsonl
next: npx retest inspect .retest/runs/2026-12-08T21-05-56.418Z --test "examples/task.retest.ts > saves a task" --json
next: npx retest run examples/task.retest.ts:3 --keep
      keeps the failing screen open, to look at and try a line on`;

// Retest prints it without colour; the page colours it, its words untouched,
// so each fact's first word, what failed and the next command read at a glance.
const lines: TerminalSegment[][] = REPORT.split('\n').map(colourAgentLine);
</script>
