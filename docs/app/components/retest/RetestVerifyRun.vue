<template>
  <!-- `retest verify` on one passing test. The app in its window runs the
       test again and again: once as it is, once with POST /api/tasks answered
       with 500 inside the browser, where the task still shows and the test
       still passes, so the change is missed; once with the click on Save
       skipped, where the check fails and the change is caught. Then the test
       reloads and checks the task again, and the failed save is caught too.
       Retest's card keeps the score, with the beta's words or a plain line
       under each run. It plays while in view, holds the end,
       and starts again; a reader who asked for less motion sees the end,
       still. The two panels stand side by side on a stage wide enough for
       them, and one above the other on a narrow one. -->
  <div ref="frame">
    <RetestChapterStage chapter="verify" fit>
      <div class="@container">
        <div
          class="mx-auto grid max-w-3xl content-center gap-3 p-4 @lg:aspect-4/3 @lg:grid-cols-[minmax(0,0.92fr)_minmax(0,1.08fr)]
            @lg:items-center @lg:px-5 @lg:py-4"
        >
          <RetestSceneWindow address="localhost">
            <div ref="screen" aria-hidden="true" class="relative">
              <div class="px-5 pt-5 pb-4">
                <div class="flex items-baseline justify-between">
                  <p class="text-lg font-semibold text-foreground">Tasks</p>
                  <p class="text-13 text-muted-foreground">{{ shown ? 3 : 2 }} open</p>
                </div>
                <div class="mt-3 flex gap-2">
                  <span
                    class="flex h-10 min-w-0 flex-1 items-center rounded-lg border bg-background px-3 text-sm transition-colors duration-200"
                    :class="typing ? 'border-foreground/40 ring-3 ring-foreground/5' : 'border-border'"
                    data-stage-target="title"
                  >
                    <span v-if="typed" class="truncate text-foreground">{{ typed }}</span>
                    <span v-else class="text-muted-foreground">New task</span>
                  </span>
                  <span
                    class="flex h-10 w-16 shrink-0 items-center justify-center rounded-lg bg-primary text-sm font-medium text-primary-foreground
                      outline-offset-2 transition-opacity duration-200"
                    :class="skipped ? 'opacity-40 outline-2 outline-mark-fail outline-dashed' : ''"
                    data-stage-target="save"
                  >Save</span>
                </div>
                <ul class="mt-3 divide-y divide-border rounded-lg border border-border transition-opacity duration-200" :class="reloading ? 'opacity-0' : ''">
                  <li v-if="shown" class="flex items-center gap-3 bg-surface-2 px-3 py-2 text-sm text-foreground">
                    <span class="size-4 rounded-full border border-border-strong" />{{ TITLE }}
                  </li>
                  <li v-for="task in TASKS" :key="task" class="flex items-center gap-3 px-3 py-2 text-sm text-foreground">
                    <span class="size-4 rounded-full border border-border-strong" />{{ task }}
                  </li>
                </ul>
              </div>
              <!-- The request the press sent, and what came back. -->
              <div class="flex h-9 items-center justify-between gap-3 border-t border-border bg-surface-1 px-5 font-mono text-13 whitespace-nowrap">
                <span class="text-muted-foreground">POST /api/tasks</span>
                <LoaderCircleIcon v-if="network === 'waiting'" class="size-3.5 animate-spin text-muted-foreground motion-reduce:animate-none" />
                <span v-else-if="network" class="font-semibold" :class="NETWORK[network]">{{ network }}</span>
              </div>
              <RetestStagePointer :container="screen" :pressed="pressed" :target="pointing" />
            </div>
          </RetestSceneWindow>

          <RetestSceneCard file="tasks.spec.ts">
            <div class="mt-4 flex items-center justify-between gap-3">
              <p class="truncate text-base font-semibold text-foreground">saves a task</p>
              <span
                class="inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-13 font-semibold transition-colors duration-300"
                :class="VERDICT[verdict].pill"
              >
                <component :is="VERDICT[verdict].icon" aria-hidden="true" class="size-3.5" :class="verdict === 'running' ? 'animate-spin motion-reduce:animate-none' : ''" />
                {{ VERDICT[verdict].label }}
              </span>
            </div>

            <!-- The rows as they stand, over an unseen copy of how they end,
                 which keeps the card its final size from the start. -->
            <div class="mt-4 grid grid-cols-[minmax(0,1fr)]">
              <ul
                v-for="(list, index) in [rows, finalRows]"
                :key="index"
                :aria-hidden="index === 1"
                class="col-start-1 row-start-1 space-y-2.5"
                :class="index === 1 ? 'invisible' : ''"
              >
                <template v-for="row in list" :key="row.run">
                  <li v-if="row.state !== 'hidden'" class="verify-rise">
                    <div class="flex items-center justify-between gap-3">
                      <span class="flex min-w-0 items-center gap-2 text-13 font-semibold text-foreground">
                        <LoaderCircleIcon
                          v-if="row.state === 'running'"
                          aria-hidden="true"
                          class="size-4 shrink-0 animate-spin text-muted-foreground motion-reduce:animate-none"
                        />
                        <span
                          v-else-if="row.state === 'done'"
                          class="flex size-4 shrink-0 items-center justify-center rounded-full text-background"
                          :class="OUTCOME[row.outcome].dot"
                        >
                          <component :is="OUTCOME[row.outcome].icon" aria-hidden="true" class="size-2.5" stroke-width="3.5" />
                        </span>
                        <span v-else class="size-4 shrink-0 rounded-full border border-dashed border-border-strong" />
                        <span class="truncate">{{ row.name }}</span>
                      </span>
                      <span v-if="row.state === 'done'" class="shrink-0 rounded-full px-2 py-0.5 text-13 font-semibold" :class="OUTCOME[row.outcome].pill">
                        {{ row.outcome }}
                      </span>
                    </div>
                    <div class="mt-1 pl-6 text-13 leading-snug">
                      <code
                        v-if="row.fix"
                        class="mb-1 block w-fit rounded-md bg-mark-pass/10 px-1.5 py-0.5 font-mono wrap-anywhere text-mark-pass-text"
                      ><template v-for="(line, index) in row.fix" :key="line"><br v-if="index > 0">+ {{ line }}</template></code>
                      <p v-if="row.state === 'done'" class="verify-rise" :class="OUTCOME[row.outcome].text">{{ row.said }}</p>
                    </div>
                  </li>
                </template>
              </ul>
            </div>
          </RetestSceneCard>
        </div>
      </div>
    </RetestChapterStage>
  </div>
</template>

<script setup lang="ts">
import type { Component } from 'vue';
import { CheckIcon, LoaderCircleIcon, XIcon } from '@lucide/vue';

type Outcome = 'missed' | 'caught';
type Verdict = 'running' | 'passed' | 'nothing' | 'real';
type RowState = 'hidden' | 'waiting' | 'running' | 'done';
type Network = '' | 'waiting' | '201' | '500' | 'not sent';

const TITLE = 'Book flights';
const TASKS = ['Plan the launch', 'Email the team'];

// The runs the window shows, in order: the test as it is, network-fail,
// skip-action, and network-fail again once the test reloads before its
// check. Each has the same moments, counted from its start.
const RUNS = [
  { start: 300, mutant: '' },
  { start: 3100, mutant: 'network-fail' },
  { start: 6500, mutant: 'skip-action' },
  { start: 10200, mutant: 'network-fail' },
] as const;
const AT = { typeFrom: 300, typeEach: 45, pointSave: 950, press: 1300, answer: 1850, reload: 2250, end: 17500 } as const;
/** When each run's outcome shows, after its start. The last waits for the reload. */
const SETTLE = [2200, 2200, 2000, 3000];
/** When the test's new line shows: after Retest's next step, before the last run. */
const FIX_AT = 9300;

// The verdicts are the beta's own (docs/verdicts.md). Before Retest gives
// one, the pill says only that Playwright passed the test.
const OUTCOME: Record<Outcome, { pill: string; dot: string; icon: Component; text: string }> = {
  missed: { pill: 'bg-mark-fail text-mark-fail-ink', dot: 'bg-mark-fail', icon: XIcon, text: 'text-mark-fail-text' },
  caught: { pill: 'bg-mark-pass text-mark-pass-ink', dot: 'bg-mark-pass', icon: CheckIcon, text: 'text-muted-foreground' },
};
const VERDICT: Record<Verdict, { label: string; pill: string; icon: Component }> = {
  running: { label: 'Running', pill: 'bg-surface-2 text-muted-foreground', icon: LoaderCircleIcon },
  passed: { label: 'Playwright passed', pill: 'bg-mark-pass text-mark-pass-ink', icon: CheckIcon },
  nothing: { label: 'Proves nothing', pill: 'bg-mark-fail text-mark-fail-ink', icon: XIcon },
  real: { label: 'Real pass', pill: 'bg-mark-pass text-mark-pass-ink', icon: CheckIcon },
};
const NETWORK: Record<Exclude<Network, '' | 'waiting'>, string> = {
  '201': 'text-mark-pass-text',
  '500': 'text-mark-fail-text',
  'not sent': 'font-normal text-muted-foreground',
};

const frame = useTemplateRef<HTMLElement>('frame');
const screen = useTemplateRef<HTMLElement>('screen');
const reducedMotion = usePreferredReducedMotion();
const { time, ended, replay } = useDemoClock({ duration: AT.end, target: frame });

watch(ended, (isEnded) => {
  if (isEnded && reducedMotion.value !== 'reduce') replay();
});

function settled(run: number): number {
  return (RUNS[run]?.start ?? 0) + (SETTLE[run] ?? 0);
}

/** The run the window shows, and how far into it the clock is. */
const run = computed(() => Math.max(0, RUNS.findLastIndex(each => time.value >= each.start)));
const local = computed(() => time.value - (RUNS[run.value]?.start ?? 0));
const skipping = computed(() => RUNS[run.value]?.mutant === 'skip-action');

const skipped = computed(() => skipping.value && local.value >= AT.press);
const shown = computed(() => !skipping.value && local.value >= AT.press + 50 && !(run.value === 3 && local.value >= AT.reload + 200));
const reloading = computed(() => run.value === 3 && local.value >= AT.reload && local.value < AT.reload + 400);
const typing = computed(() => local.value >= AT.typeFrom - 100 && local.value < AT.press);
const typed = computed(() => {
  if (local.value >= AT.press && !skipping.value) return '';
  return TITLE.slice(0, Math.max(0, Math.floor((local.value - AT.typeFrom) / AT.typeEach)));
});
const pressed = computed(() => !skipping.value && local.value >= AT.press && local.value < AT.press + 160);
const pointing = computed(() => {
  if (time.value < RUNS[0].start || local.value >= (SETTLE[run.value] ?? 0)) return null;
  return local.value < AT.pointSave ? 'title' : 'save';
});
const network = computed<Network>(() => {
  if (local.value < AT.press) return '';
  if (skipping.value) return 'not sent';
  if (local.value < AT.answer) return 'waiting';
  return run.value === 0 ? '201' : '500';
});

// Retest's card: one row for each changed run, the last only once the test
// has its new line. The test's verdict follows the runs: it passed, then
// proves nothing once the failed save is missed, then is a real pass once
// its new line catches the failed save too.
const verdict = computed<Verdict>(() => {
  if (time.value >= settled(3)) return 'real';
  if (time.value >= settled(1)) return 'nothing';
  return time.value >= settled(0) ? 'passed' : 'running';
});
const rows = computed(() => [
  // The missed change in the beta's report words; the caught ones in plain words.
  { run: 1, name: 'Failed save', said: 'The test still passed when the POST request answered 500.', outcome: 'missed' as Outcome },
  { run: 2, name: 'Skipped action', said: 'The check failed when the click was skipped.', outcome: 'caught' as Outcome },
  { run: 3, name: 'Failed save', said: 'The check after the reload failed.', outcome: 'caught' as Outcome, fix: ['await page.reload()', 'await expect(task).toBeVisible()'] },
].map((row) => {
  const start = RUNS[row.run]?.start ?? 0;
  const state: RowState = row.run === 3 && time.value < FIX_AT ? 'hidden' : time.value >= settled(row.run) ? 'done' : time.value >= start ? 'running' : 'waiting';
  return { ...row, state, final: false };
}));
const finalRows = computed(() => rows.value.map(row => ({ ...row, state: 'done' as RowState, final: true })));
</script>

<style scoped>
@media (prefers-reduced-motion: no-preference) {
  .verify-rise {
    animation: verify-rise 300ms ease-out;
  }
}

@keyframes verify-rise {
  from {
    opacity: 0;
    translate: 0 4px;
  }
}
</style>
