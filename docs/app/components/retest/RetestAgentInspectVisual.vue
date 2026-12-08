<template>
  <!-- A coding agent following Retest's report: the first lines of the short
       report it reads (src/reporters/agent.ts), its next command picked out,
       and below it what that command answers, the check the run recorded, in
       Retest's own JSON. The report and the answer are the same failing run as
       the section further down, printed by Retest itself; the answer shows the
       lines about the check, and a quiet ellipsis stands for the lines between
       them. The agent decides what to do with it; nothing here changes the
       app. A line longer than the pane is cut with an ellipsis. It plays once,
       when it comes into view; a reader who asked for less motion sees the
       end. -->
  <div
    ref="root"
    class="w-full max-w-sm overflow-hidden rounded-lg border border-border bg-background px-3 py-2.5 font-mono text-11
      leading-4.5 text-foreground shadow-xs dark:bg-surface-1"
  >
    <motion.div
      v-for="(line, index) in REPORT"
      :key="`report-${index}`"
      :animate="{ opacity: time >= line.at ? 1 : 0 }"
      class="flex min-h-4.5 items-center gap-2 rounded-sm"
      :class="line.next ? '-mx-1.5 bg-foreground/6 px-1.5' : ''"
      :initial="false"
      :transition="print"
    >
      <span class="flex w-3.5 shrink-0 justify-center">
        <StatusMark v-if="line.failed" :size="14" status="failed" />
      </span>
      <span class="truncate whitespace-pre"><span
        v-for="(segment, position) in colourAgentLine(line.text)"
        :key="position"
        :class="toneClass(segment.tone)"
      >{{ segment.text }}</span></span>
    </motion.div>

    <!-- The answer, under the command that asked for it. -->
    <div class="mt-1 ml-1.5 border-l border-border pl-3.5">
      <motion.div
        v-for="(line, index) in ANSWER"
        :key="`answer-${index}`"
        :animate="{ opacity: time >= line.at ? 1 : 0 }"
        class="min-h-4.5 truncate"
        :initial="false"
        :transition="print"
      >
        <span class="whitespace-pre"><span
          v-for="(segment, position) in jsonLine(line.text)"
          :key="position"
          :class="toneClass(segment.tone)"
        >{{ segment.text }}</span></span>
      </motion.div>
    </div>
  </div>
</template>

<script setup lang="ts">
import type { TerminalSegment } from './RetestTerminalLines.vue';
import { motion } from 'motion-v';
import { colourAgentLine, toneClass } from './RetestTerminalLines.vue';

type ReportLine = { text: string; at: number; failed?: boolean; next?: boolean };
type AnswerLine = { text: string; at: number };

// The report's first lines and its last, the command it hands over, as Retest's
// agent reporter printed them for the run.
const REPORT: ReportLine[] = [
  { text: 'retest: 1 failed (1) in 7.4s, exit 1', at: 0, failed: true },
  { text: 'fail examples/task.retest.ts:7 saves a task', at: 120 },
  { text: '  check_failed toHaveText getByTestId(\'saved-task\')', at: 240 },
  { text: 'next: npx retest inspect .retest/runs/2026-10-15T09-15-00.000Z --test "examples/task.retest.ts > saves a task" --json', at: 600, next: true },
];

/** Lines of the answer left out between the ones shown. */
const SKIPPED = '…';

// What that command printed about the failed check: lines of the check's own
// record in the run's events, word for word, set back to the answer's edge.
const ANSWER: AnswerLine[] = [
  { text: '"matcher": "toHaveText",', at: 1300 },
  { text: SKIPPED, at: 1380 },
  { text: '"expected": {', at: 1460 },
  { text: '  "text": "Release checklist",', at: 1540 },
  { text: SKIPPED, at: 1620 },
  { text: '"actual": {', at: 1700 },
  { text: '  "text": "Release checklis",', at: 1780 },
];

const DURATION = 2000;

const JSON_WORDS = /(?<key>"[^"]*"(?=:))|(?<string>"[^"]*")|(?<number>\b\d+\b)|(?<punctuation>[{}:,])/gu;

// A line of JSON as code: its keys, its strings, its numbers and its
// punctuation, and an ellipsis for skipped lines left quiet.
function jsonLine(text: string): TerminalSegment[] {
  if (text === SKIPPED) return [{ text, tone: 'dim' }];
  const segments: TerminalSegment[] = [];
  let last = 0;
  for (const match of text.matchAll(JSON_WORDS)) {
    const at = match.index ?? 0;
    if (at > last) segments.push({ text: text.slice(last, at), tone: 'plain' });
    const { key, string, number } = match.groups ?? {};
    const tone = key ? 'property' : string ? 'string' : number ? 'number' : 'punctuation';
    segments.push({ text: match[0], tone });
    last = at + match[0].length;
  }
  if (last < text.length) segments.push({ text: text.slice(last), tone: 'plain' });
  return segments;
}

const root = useTemplateRef<HTMLDivElement>('root');
const { time } = useDemoClock({ duration: DURATION, target: root });

// A line arrives the way a terminal writes it, softened by a frame or two, and
// at once for a reader who asked for less motion.
const reducedMotion = usePreferredReducedMotion();
const print = computed(() => ({ duration: reducedMotion.value === 'reduce' ? 0 : 0.15, ease: 'easeOut' as const }));
</script>
