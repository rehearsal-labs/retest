<template>
  <!-- One web flow on its way through Rehearsal, read from left to right: the
       stages it passes, ticking in order once the stage is seen; the test it
       became, the first lines of a Retest test written the way Rehearsal's
       codifier writes one, filling in while it is written; and the check it
       posts on GitHub once the saved test has passed again in a fresh
       browser, drawn as the home page draws it (DemoGithubMergeBox) with the
       words Rehearsal's own check writes for one test. One supported web flow,
       nothing more. It plays once; a reader who asked for less motion sees the
       end. The picture says what the section's words say, so a screen reader
       hears the words alone. -->
  <div
    ref="root"
    aria-hidden="true"
    class="grid gap-4 rounded-xl border border-border bg-surface-2 p-4 md:p-6 lg:grid-cols-[15rem_minmax(0,1fr)_22rem]
      lg:items-center dark:bg-background"
  >
    <ol class="rounded-xl border border-border bg-background px-4 py-2 shadow-xs dark:bg-surface-1">
      <li
        v-for="(stage, index) in STAGES"
        :key="stage"
        class="relative flex items-start gap-3 py-2"
      >
        <!-- The rail runs from this stage's mark to the next one's and stops at both. -->
        <span
          v-if="index < STAGES.length - 1"
          class="absolute top-8 -bottom-1 left-2.5 w-px bg-border"
        />
        <StatusMark :size="20" :status="statusOf(index)" />
        <span
          class="pt-px text-13 leading-5 transition-colors duration-200 motion-reduce:transition-none"
          :class="statusOf(index) === 'never' ? 'text-muted-foreground' : 'text-foreground'"
        >{{ stage }}</span>
      </li>
    </ol>

    <figure class="min-w-0 overflow-hidden rounded-xl border border-border bg-background shadow-xs dark:bg-surface-1">
      <figcaption class="flex h-9 items-center gap-2 border-b border-border px-3.5 text-xs text-muted-foreground">
        <FileIcon class="size-3.5 shrink-0" />
        <span class="truncate font-mono">{{ FILE }}</span>
      </figcaption>
      <pre class="overflow-hidden px-3.5 py-3 font-mono text-11 leading-4.5 text-foreground"><code><motion.span
        v-for="(line, index) in LINES"
        :key="index"
        :animate="{ opacity: index < written ? 1 : 0 }"
        class="block min-h-4.5 whitespace-pre"
        :initial="false"
        :transition="appear"
      ><span
        v-for="(token, position) in line"
        :key="position"
        :class="CODE_TONE_CLASS[token.tone]"
      >{{ token.text }}</span></motion.span></code></pre>
    </figure>

    <motion.div
      :animate="checked ? { opacity: 1, y: 0 } : { opacity: 0, y: 6 }"
      class="min-w-0"
      :initial="false"
      :transition="appear"
    >
      <DemoGithubMergeBox allPassed :checks="CHECKS" />
    </motion.div>
  </div>
</template>

<script setup lang="ts">
import type { SiteStatus } from '~/components/site/StatusMark.vue';
import type { DemoGithubCheck } from '~/utils/demo-github';
import { FileIcon } from '@lucide/vue';
import { motion } from 'motion-v';
import { highlight } from '~~/shared/highlight';
import { CODE_TONE_CLASS } from '~/utils/code-tokens';

const STAGES = ['Flow saved', 'Test written', 'Passed', 'Verified in a fresh browser'] as const;

const FILE = 'tests/member-saves-a-task.retest.ts';

// The first lines of the test a saved flow becomes: imports from Retest and
// nothing else, the participant declared as an app of its own, each action in
// a step, and the password typed from a secret the file never holds.
const SOURCE = `import { expect, secret, test } from '@rehearsal-labs/retest'

test('Member saves a task', { apps: ['member'] }, async ({ member }) => {
  await test.step('Sign in', async () => {
    await member.goto('/sign-in')
    await member.getByLabel('Email').fill(secret('email'))
    await member.getByLabel('Password').fill(secret('password'))`;

const LINES = highlight(SOURCE, 'typescript');

// What Rehearsal writes on the commit for one passing test
// (packages/integrations/src/github/check-output.ts).
const CHECKS: DemoGithubCheck[] = [
  { key: 'rehearsal', name: 'Rehearsal', summary: '1 test passed', detail: 'Every test passed.' },
];

// The moments of the picture, in milliseconds from when it comes into view:
// each stage runs, then passes, and the next starts; the test fills in while
// it is written, and the check lands after the last stage.
const FIRST_RUN = 300;
const STAGE_RUN = 650;
const BETWEEN = 250;
const CHECK_AFTER = 300;

function runsAt(index: number): number {
  return FIRST_RUN + index * (STAGE_RUN + BETWEEN);
}

function passesAt(index: number): number {
  return runsAt(index) + STAGE_RUN;
}

const CHECKED_AT = passesAt(STAGES.length - 1) + CHECK_AFTER;
const DURATION = CHECKED_AT + 400;

const root = useTemplateRef<HTMLDivElement>('root');
const { time } = useDemoClock({ duration: DURATION, target: root });

function statusOf(index: number): SiteStatus {
  if (time.value >= passesAt(index)) return 'passed';
  return time.value >= runsAt(index) ? 'running' : 'never';
}

// The test's lines arrive while "Test written" runs.
const written = computed(() => {
  const share = (time.value - runsAt(1)) / STAGE_RUN;
  return Math.round(Math.min(1, Math.max(0, share)) * LINES.length);
});

const checked = computed(() => time.value >= CHECKED_AT);

const reducedMotion = usePreferredReducedMotion();
const appear = computed(() => ({ duration: reducedMotion.value === 'reduce' ? 0 : 0.2, ease: 'easeOut' as const }));
</script>
