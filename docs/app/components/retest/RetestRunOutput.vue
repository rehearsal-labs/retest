<template>
  <!-- The terminal beside a test: the command that ran it in the strip, then
       what Retest printed. The lines print in the order Retest writes them,
       the first time the pane is seen and each time its tab is chosen again:
       the header at once, each test as it finishes, then the summary. They
       print only while the pane is on screen and its tab is the chosen one;
       the printing waits where it is while either is not, and goes on from
       there. A reader who asked for less motion is shown the whole output at
       once. -->
  <div ref="root" class="flex min-w-0 flex-col">
    <div class="flex h-10 shrink-0 items-center gap-2 border-b border-border px-4 font-mono text-11">
      <span aria-hidden="true" class="select-none text-muted-foreground">$</span>
      <span class="truncate text-foreground"><span
        v-for="(segment, index) in colourRetest(command)"
        :key="index"
        :class="toneClass(segment.tone)"
      >{{ segment.text }}</span></span>
    </div>
    <!-- A line wider than the pane wraps at its edge and goes on from the
         first column, as in a terminal, but between words, so a test's
         targets are read whole beside the code. -->
    <RetestTerminalLines
      class="px-4 py-3 whitespace-pre-wrap wrap-break-word"
      :lines="lines.map(line => line.segments)"
      :printed="printed"
    />
  </div>
</template>

<script lang="ts">
import type { TerminalSegment } from './RetestTerminalLines.vue';
import { colourRetest, colourRunLine, toneClass } from './RetestTerminalLines.vue';

/**
 * A line of output and when Retest writes it: before the tests, as a test
 * finishes, or in the summary at the end.
 */
export type PrintedLine = { segments: TerminalSegment[]; phase: 'start' | 'test' | 'end' };

/**
 * What `retest run` prints for a passing run, coloured, each line with when it
 * prints: the header and the apps as the run starts, each test as it
 * finishes, and the summary at the end.
 */
export function printedLines(output: string): PrintedLine[] {
  const lines = output.split('\n');
  const firstTest = lines.findIndex(line => line.startsWith('    ✓'));
  const lastTest = lines.findLastIndex(line => line.startsWith('    ✓'));
  return lines.map((line, index): PrintedLine => {
    if (index < firstTest) return { segments: colourRunLine(line), phase: 'start' };
    if (index <= lastTest) return { segments: colourRunLine(line), phase: 'test' };
    return { segments: colourRunLine(line), phase: 'end' };
  });
}
</script>

<script setup lang="ts">
const props = defineProps<{
  command: string;
  lines: PrintedLine[];
  /** Whether this pane's tab is the one showing; choosing it again prints it again. */
  active: boolean;
}>();

// How far the printing has got, for a picture beside the pane that marks what
// the printed lines report as they arrive.
const emit = defineEmits<{ printed: [lines: number] }>();

/** How long the whole output takes to print, in milliseconds. */
const PRINT_MS = 800;

// The moment each line prints. The header lines follow each other closely,
// a test takes a beat, and the summary arrives in one quick run at the end.
const moments = computed(() => {
  const ending = props.lines.filter(line => line.phase === 'end').length;
  const counted = { start: 0, test: 0, end: 0 };
  return props.lines.map((line) => {
    const index = counted[line.phase]++;
    if (line.phase === 'start') return 40 + index * 70;
    if (line.phase === 'test') return 420 + index * 100;
    return ending < 2 ? PRINT_MS : 560 + index * ((PRINT_MS - 560) / (ending - 1));
  });
});

/** How much of the pane must show before it counts as seen, as the demo clock reckons it. */
const SEEN = 0.4;

const root = useTemplateRef<HTMLDivElement>('root');
// The pane decides when its clock runs, so the clock is never left to start on
// its own: a pane can be in view and hidden behind the chosen tab at once.
const { time, play, pause, seek } = useDemoClock({
  duration: PRINT_MS,
  target: root,
  autoplay: false,
  threshold: SEEN,
});

const printed = computed(() => moments.value.filter(at => time.value >= at).length);
watch(printed, lines => emit('printed', lines), { immediate: true });

const reducedMotion = usePreferredReducedMotion();
const mounted = useMounted();

const seen = ref(false);
useIntersectionObserver(root, (entries) => {
  const entry = entries[entries.length - 1];
  seen.value = entry !== undefined && entry.isIntersecting && entry.intersectionRatio >= SEEN;
}, { threshold: SEEN });

// Choosing the tab prints its output again from the start, once it is seen.
watch(() => props.active, (active) => {
  if (active && reducedMotion.value !== 'reduce') seek(0);
});

watch([mounted, seen, () => props.active, reducedMotion], ([isMounted, isSeen, active, motion]) => {
  if (!isMounted) return;
  if (motion === 'reduce') {
    pause();
    seek(PRINT_MS);
    return;
  }
  if (isSeen && active && time.value < PRINT_MS) play();
  else pause();
}, { immediate: true });
</script>
