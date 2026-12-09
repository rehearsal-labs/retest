<template>
  <!-- One band under the apps: the test as it runs, five lines of it with the
       running one held in the middle and lit. Each line that acts on an app
       wears that app's name, and each line that has run is ticked, a check in
       the pass colour. When the run ends, the test gives way to the two rows
       of Retest's report that say it passed, cut from the report as they
       stand; the page is drawn at that end. The run's time is left out: a run
       with native apps takes a minute, which would read as one test's speed. -->
  <div class="overflow-hidden rounded-xl border border-border bg-background text-left shadow-sm dark:bg-surface-1">
    <div class="flex h-9 items-center gap-3 border-b border-border pr-1.5 pl-3 md:pl-4 lg:pl-5">
      <span aria-hidden="true" class="shrink-0 text-xs text-muted-foreground">Example run</span>
      <span aria-hidden="true" class="min-w-0 flex-1 truncate font-mono text-11 text-foreground">{{ STAGE_FILE }}</span>
      <slot name="control" />
    </div>

    <div ref="viewport" aria-hidden="true" class="relative h-30 overflow-hidden">
      <div
        ref="list"
        class="retest-stage-screen absolute inset-x-0 top-0"
        :class="[jumping ? 'transition-none' : GLIDE, reported ? 'opacity-0' : 'opacity-100']"
        :style="{ translate: `0 ${offset}px` }"
      >
        <div
          v-for="(line, index) in LINES"
          :key="index"
          class="mx-1 flex items-start gap-2 rounded-md px-2 transition-colors duration-200
            motion-reduce:transition-none md:mx-2 lg:mx-3"
          :class="lines[index] === 'running' ? 'bg-surface-2' : ''"
          :data-line="index"
        >
          <span class="hidden h-6 w-11 shrink-0 items-center md:flex lg:w-12">
            <span v-if="line.app" class="flex" :class="chipClass(index)">{{ line.app }}</span>
          </span>
          <!-- On a phone the name stands at the start of the statement's
               first row instead, so the rows it wraps onto keep the width. -->
          <code
            class="retest-stage-code min-w-0 flex-1 font-mono text-11 leading-5 whitespace-pre-wrap wrap-break-word
              text-foreground md:leading-6 lg:text-xs lg:leading-6"
          ><span
            v-if="line.app"
            class="mr-1 inline-flex indent-0 align-text-bottom md:hidden"
            :class="chipClass(index)"
          >{{ line.app }}</span><span
            v-for="(token, position) in line.tokens"
            :key="position"
            :class="CODE_TONE_CLASS[token.tone]"
          >{{ token.text }}</span></code>
          <span class="flex h-5 w-3.5 shrink-0 items-center md:h-6">
            <CheckIcon
              v-if="lines[index] === 'passed'"
              class="retest-stage-appear size-3.5 text-mark-pass"
              :strokeWidth="2.5"
            />
            <CheckIcon
              v-else-if="lines[index] === 'done'"
              class="retest-stage-appear size-3.5 text-muted-foreground/60"
              :strokeWidth="2"
            />
          </span>
        </div>
      </div>

      <div
        class="retest-stage-screen absolute inset-0 flex flex-col justify-center transition-opacity duration-300
          motion-reduce:transition-none"
        :class="reported ? 'opacity-100' : 'opacity-0'"
      >
        <div v-for="(row, index) in SUMMARY" :key="index" class="mx-1 flex gap-2 px-2 md:mx-2 lg:mx-3">
          <span class="hidden w-11 shrink-0 md:block lg:w-12" />
          <code class="font-mono text-11 leading-6 whitespace-pre lg:text-xs"><span
            v-for="(segment, position) in row"
            :key="position"
            :class="toneClass(segment.tone)"
          >{{ segment.text }}</span></code>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import type { CodeToken } from '~~/shared/highlight';
import type { StageApp, StageLineState } from '~/utils/retest-stage';
import { CheckIcon } from '@lucide/vue';
import { highlight } from '~~/shared/highlight';
import { CODE_TONE_CLASS } from '~/utils/code-tokens';
import { STAGE_FILE, STAGE_SOURCE, STAGE_STEPS, STAGE_SUMMARY } from '~/utils/retest-stage';
import { colourRunLine, toneClass } from './RetestTerminalLines.vue';

const props = defineProps<{
  lines: StageLineState[];
  /** The line to keep in view, from 0. */
  focus: number;
  /** Whether the run has ended, so the band shows the report's rows in place of the test. */
  reported: boolean;
  /** Whether the scene has started moving since the page was drawn. */
  live: boolean;
}>();

type Line = { tokens: CodeToken[]; app?: StageApp };

// Each line with the app its statement acts on; a statement that only computes
// acts on none.
const LINES: Line[] = highlight(STAGE_SOURCE, 'typescript').map((tokens, index) => {
  const app = STAGE_STEPS.find(step => step.line - 1 === index)?.app;
  return app === undefined ? { tokens } : { tokens, app };
});

const SUMMARY = STAGE_SUMMARY.map(colourRunLine);

const CHIP = 'h-4 items-center rounded-full border px-1.5 font-mono text-10 leading-none transition-colors '
  + 'duration-200 motion-reduce:transition-none';
/** How the test moves to the next line, and fades as the run reports or starts again. */
const GLIDE = 'transition-[translate,opacity] duration-300 ease-out motion-reduce:transition-none';

/** An app's name on its line: filled while the line runs, quiet otherwise. */
function chipClass(index: number): string {
  const tone = props.lines[index] === 'running'
    ? 'border-foreground bg-foreground text-background'
    : 'border-border text-muted-foreground';
  return `${CHIP} ${tone}`;
}

/** How many lines the test may move at once and still glide; further, as when a run starts again, it jumps. */
const GLIDE_LINES = 4;

const viewport = useTemplateRef<HTMLDivElement>('viewport');
const list = useTemplateRef<HTMLDivElement>('list');
const { height: viewportHeight } = useElementSize(viewport);

const offset = ref(0);
const jumping = ref(false);

// The running line is held in the middle of the band, except near the top and
// the end of the test, where the band stops at its first or last line.
async function place(): Promise<void> {
  const box = viewport.value;
  const lines = list.value;
  if (!props.live || !box || !lines) return;
  const line = lines.querySelector<HTMLElement>(`[data-line="${props.focus}"]`);
  if (!line) return;
  const lowest = Math.min(0, box.clientHeight - lines.offsetHeight);
  const wanted = box.clientHeight / 2 - (line.offsetTop + line.offsetHeight / 2);
  const next = Math.round(Math.min(0, Math.max(lowest, wanted)));
  const far = Math.abs(next - offset.value) > line.offsetHeight * GLIDE_LINES;
  jumping.value = far;
  offset.value = next;
  if (!far) return;
  await nextTick();
  lines.getBoundingClientRect();
  jumping.value = false;
}

watch([() => props.focus, () => props.live, viewportHeight], () => nextTick(place), { immediate: true });
</script>

<style scoped>
/* A statement too long for the band wraps between words, or inside a word that
   has no room, and goes on a few letters further in, the way an editor wraps a
   long line. */
.retest-stage-code {
  padding-left: 4ch;
  text-indent: -4ch;
}
</style>
