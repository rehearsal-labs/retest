<template>
  <RetestTerminalLines :lines="lines" />
</template>

<script setup lang="ts">
import type { TerminalSegment } from './RetestTerminalLines.vue';
import { colourAgentLine } from './RetestTerminalLines.vue';

// The same run as the card, as Retest reports it to a coding agent: its own
// agent reporter printed it from the same events, unchanged except where
// 0.7.0 prints differently: the longer compared line and no scope line.
const REPORT = `retest: 1 failed (1) in 7.4s, exit 1
fail examples/task.retest.ts:7 saves a task
  check_failed toHaveText getByTestId('saved-task')
  expected "Release checklist" received "Release checklis" waited 5002ms for toHaveText, looked 14 times, limit 5000ms
  compared whole text, zero-width spaces and soft hyphens dropped, ends trimmed, each run of spaces or line breaks read as one space
  screenshot .retest/runs/2026-10-15T09-15-00.000Z/artifacts/saves-a-task-failure.png
  diagnostics page: console empty · network 2 requests · .retest/runs/2026-10-15T09-15-00.000Z/diagnostics/m4t8k2q9vx-page.jsonl
next: npx retest inspect .retest/runs/2026-10-15T09-15-00.000Z --test "examples/task.retest.ts > saves a task" --json`;

// Retest prints it without colour; the page colours it, its words untouched,
// so each fact's first word, what failed and the next command read at a glance.
const lines: TerminalSegment[][] = REPORT.split('\n').map(colourAgentLine);
</script>
