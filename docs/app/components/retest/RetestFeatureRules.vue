<template>
  <!-- The rules card's picture: one run of the profile settings test told as
       a timeline, in three scenarios picked from a pill above it, the
       site's pill with a highlight that glides to the chosen one. Each step
       is a short label after a mark: a quiet green tick where the step went
       as it should, a neutral arrow where the server answers, a rose cross
       where a check fails, an empty dashed ring where a check is missing,
       and an amber warning where the test passed anyway. One thin rail
       joins the marks and fills up to the step the run has reached, rose
       into the step that goes wrong, and Retest's finding sits at the foot of
       the timeline in plain words. Nothing glows. When a scenario opens its
       steps are reached one after another and then the finding rises; off
       screen they wait. The open scenario's pill fills a thin rose line over
       the six and a half seconds it stays open, then the next one opens; the
       pointer or focus on the picture holds it. With less motion asked for
       every step shows at once and the scenarios wait for a press. -->
  <div
    ref="root"
    class="@container flex w-full flex-col gap-3 self-stretch py-1"
    :data-paused="paused ? '' : undefined"
    :data-waiting="visible ? undefined : ''"
    @focusin="focused = true"
    @focusout="focused = false"
    @mouseenter="hovered = true"
    @mouseleave="hovered = false"
  >
    <div
      aria-label="Scenarios"
      class="relative grid grid-cols-3 gap-1 rounded-full bg-surface-2 p-1 ring-1 ring-border ring-inset"
      role="group"
    >
      <span
        aria-hidden="true"
        class="absolute inset-y-1 left-1 w-[calc((100%-1rem)/3)] rounded-full bg-background shadow-xs ring-1 ring-border
          transition-transform duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none dark:bg-surface-1
          dark:ring-border-strong"
        :style="{ transform: `translateX(calc(${active} * (100% + 0.25rem)))` }"
      />
      <button
        v-for="(scenario, index) in SCENARIOS"
        :key="scenario.name"
        :aria-label="scenario.name"
        :aria-pressed="index === active"
        class="relative flex h-8 min-w-0 items-center justify-center rounded-full px-1.5 text-xs font-medium whitespace-nowrap
          transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary
          motion-reduce:transition-none"
        :class="index === active ? 'text-foreground' : 'text-muted-foreground hover:text-foreground'"
        type="button"
        @click="show(index)"
      >
        {{ scenario.short }}<span class="hidden @md:inline">&nbsp;assertion</span>
        <span v-if="index === active" aria-hidden="true" class="absolute inset-x-5 bottom-0.75 h-0.5 overflow-hidden rounded-full bg-rose-500/15">
          <span :key="round" class="rules-fill block h-full rounded-full bg-rose-500 dark:bg-rose-400" @animationend="show(active + 1)" />
        </span>
      </button>
    </div>

    <!-- Every scenario stands in the same place and only the open one shows,
         so the picture keeps the height of the longest and the row under the
         opening never jumps when the scenario changes. Inside its fixed place
         the open one is drawn afresh on every change, so its run starts again
         from the first step. -->
    <div class="grid flex-1">
      <div
        v-for="(scenario, number) in SCENARIOS"
        :key="scenario.name"
        class="col-start-1 row-start-1 flex flex-col"
        :class="number === active ? '' : 'invisible'"
      >
        <div
          :key="number === active ? round : -1"
          class="rules-scenario flex flex-1 flex-col gap-2.5"
          :style="{ '--steps': scenario.steps.length }"
        >
          <p class="sr-only">{{ scenario.story }}</p>

          <ol
            aria-hidden="true"
            class="flex flex-1 flex-col rounded-xl border border-border bg-background px-3.5 py-3 shadow-xs @sm:px-4 @sm:py-3.5"
          >
            <li
              v-for="(step, index) in scenario.steps"
              :key="step.label"
              class="relative grid flex-1 grid-cols-[1.25rem_1fr] content-start gap-x-2.5 pb-3.5 last:flex-none last:pb-0 @sm:gap-x-3"
              :style="{ '--at': index }"
            >
              <!-- The rail from this step's mark to the next one's, filling as
                   the run reaches the next step. It stops short of both marks.
                   A scenario shorter than the longest spreads its steps, so
                   its rail is as long and the panel is filled. -->
              <span
                v-if="index < scenario.steps.length - 1"
                class="absolute top-5 bottom-0 left-[9.5px] w-px bg-border"
              >
                <span
                  class="rules-rail block h-full origin-top"
                  :class="RAIL[scenario.steps[index + 1]?.mark ?? 'pass']"
                  :style="{ '--at': index + 1 }"
                />
              </span>

              <span class="relative flex h-5 items-center justify-center">
                <!-- A step not reached yet is an empty ring. -->
                <span class="rules-ring absolute size-4 rounded-full ring-1 ring-border-strong ring-inset" />
                <span class="rules-mark relative flex size-4 items-center justify-center rounded-full" :class="MARK[step.mark]">
                  <component :is="ICON[step.mark]" :class="GLYPH[step.mark].size" :strokeWidth="GLYPH[step.mark].stroke" />
                </span>
              </span>

              <div class="rules-step min-w-0">
                <p class="text-13 leading-5" :class="LABEL[step.mark]">{{ step.label }}</p>
                <span
                  v-if="step.tag"
                  class="mt-1 inline-flex rounded-md bg-rose-500/10 px-1.5 text-11 leading-4.5 font-medium text-rose-700 ring-1
                    ring-rose-500/20 ring-inset dark:text-rose-300"
                >{{ step.tag }}</span>
              </div>
            </li>
          </ol>

          <p aria-hidden="true" class="rules-finding flex items-start gap-2 rounded-xl px-3 py-2 text-13 leading-5 text-pretty">
            <CircleAlertIcon class="mt-0.75 size-3.5 shrink-0 text-rose-500 dark:text-rose-400" />
            {{ scenario.finding }}
          </p>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import type { Component } from 'vue';
import { ArrowDownIcon, CheckIcon, CircleAlertIcon, CircleDashedIcon, TriangleAlertIcon, XIcon } from '@lucide/vue';

/** What a step's mark says: went as it should, a neutral event, failed, missing, or passed when it should not have. */
type Mark = 'pass' | 'neutral' | 'fail' | 'missing' | 'warning';

interface Step {
  label: string;
  mark: Mark;
  /** A short tag under the label. */
  tag?: string;
}

interface Scenario {
  name: string;
  /** The pill's name on a narrow card. */
  short: string;
  steps: Step[];
  finding: string;
  /** The timeline in one passage for a screen reader, ending with the finding. */
  story: string;
}

const ICON: Record<Mark, Component> = {
  pass: CheckIcon,
  neutral: ArrowDownIcon,
  fail: XIcon,
  missing: CircleDashedIcon,
  warning: TriangleAlertIcon,
};

/** A tick, cross or arrow is drawn small inside its round mark; the dashed ring and the warning are the mark. */
const GLYPH: Record<Mark, { size: string; stroke: number }> = {
  pass: { size: 'size-2.5', stroke: 3 },
  neutral: { size: 'size-2.5', stroke: 3 },
  fail: { size: 'size-2.5', stroke: 3 },
  missing: { size: 'size-4', stroke: 2 },
  warning: { size: 'size-4', stroke: 2.25 },
};

const MARK: Record<Mark, string> = {
  pass: 'bg-mark-pass/12 text-mark-pass',
  neutral: 'bg-background text-muted-foreground ring-1 ring-border-strong ring-inset',
  fail: 'bg-mark-fail text-mark-fail-ink',
  missing: 'bg-background text-rose-500 dark:text-rose-400',
  warning: 'bg-background text-amber-500 dark:text-amber-400',
};

const LABEL: Record<Mark, string> = {
  pass: 'text-foreground',
  neutral: 'text-muted-foreground',
  fail: 'text-foreground',
  missing: 'text-muted-foreground',
  warning: 'font-medium text-foreground',
};

/** The rail into a step takes the colour of what happens there. */
const RAIL: Record<Mark, string> = {
  pass: 'bg-foreground/30',
  neutral: 'bg-foreground/30',
  fail: 'bg-rose-500/70',
  missing: 'bg-rose-500/70',
  warning: 'bg-amber-500/70',
};

const SCENARIOS: Scenario[] = [
  {
    name: 'Missing assertion',
    short: 'Missing',
    steps: [
      { label: 'Open profile settings', mark: 'pass' },
      { label: 'Update name', mark: 'pass' },
      { label: 'Click Save', mark: 'pass' },
      { label: 'Check that changes were saved', mark: 'missing', tag: 'Missing assertion' },
    ],
    finding: 'The test never checks whether the changes were saved.',
    story: 'In this run the test opens profile settings, updates the name and clicks Save. Then there is no check that the '
      + 'changes were saved: a missing assertion. The test never checks whether the changes were saved.',
  },
  {
    name: 'Ignored assertion',
    short: 'Ignored',
    steps: [
      { label: 'Update name', mark: 'pass' },
      { label: 'Click Save', mark: 'pass' },
      { label: 'Check that changes were saved', mark: 'fail' },
      { label: 'Test passed despite the failed check', mark: 'warning' },
    ],
    finding: 'The test passes despite a failed assertion.',
    story: 'In this run the test updates the name and clicks Save. The check that the changes were saved fails, and the '
      + 'test passed despite the failed check. The test passes despite a failed assertion.',
  },
  {
    name: 'Premature assertion',
    short: 'Premature',
    steps: [
      { label: 'Click Save', mark: 'pass' },
      { label: 'Confirmation visible', mark: 'pass' },
      { label: 'Server responds', mark: 'neutral' },
      { label: 'Confirmation disappears', mark: 'fail' },
    ],
    finding: 'The assertion passes before the server responds, then no longer holds.',
    story: 'In this run the test clicks Save and the confirmation is visible, so the check passes. Then the server responds '
      + 'and the confirmation disappears. The assertion passes before the server responds, then no longer holds.',
  },
];

const active = ref(0);
/** Counts every change, so the open pill's line starts over even on the same scenario. */
const round = ref(0);

function show(index: number) {
  active.value = index % SCENARIOS.length;
  round.value += 1;
}

const root = useTemplateRef<HTMLElement>('root');
const visible = useElementVisibility(root);
const hovered = ref(false);
const focused = ref(false);
const paused = computed(() => !visible.value || hovered.value || focused.value);
</script>

<style scoped>
/* The finding: rose on a solid ground, quieter than the step that went
   wrong, so the timeline is read first and the finding after it. */
.rules-finding {
  color: var(--color-rose-950);
  background-color: color-mix(in oklab, var(--color-rose-500) 7%, var(--background));
  box-shadow: inset 0 0 0 1px color-mix(in oklab, var(--color-rose-500) 22%, transparent);
}

.dark .rules-finding {
  color: var(--color-rose-100);
  background-color: color-mix(in oklab, var(--color-rose-400) 10%, var(--background));
  box-shadow: inset 0 0 0 1px color-mix(in oklab, var(--color-rose-400) 24%, transparent);
}

/* The open pill's line fills over the time a scenario stays open. With less
   motion asked for it stands full and the scenarios wait for a press. A
   reached step's ring is covered by its mark, so it is hidden at rest. */
.rules-fill {
  width: 100%;
}

.rules-ring {
  opacity: 0;
}

/* A scenario opens: the run reaches its steps one after another, each rail
   filling just before the mark it leads to, and then the finding rises into
   place. Until the picture is on screen the run waits at its first step. The
   pointer or focus holds only the pill's line, never the steps, so a pressed
   scenario still plays its run. */
@media (prefers-reduced-motion: no-preference) {
  .rules-scenario {
    --start: 300ms;
    --step: 450ms;
  }

  .rules-ring {
    animation: rules-leave 0.2s ease-out calc(var(--start) + var(--at) * var(--step)) both;
  }

  .rules-mark {
    animation: rules-mark 0.35s cubic-bezier(0.22, 1, 0.36, 1) calc(var(--start) + var(--at) * var(--step)) both;
  }

  .rules-step {
    animation: rules-reach 0.3s ease-out calc(var(--start) + var(--at) * var(--step)) both;
  }

  .rules-rail {
    animation: rules-rail 0.3s ease-in-out calc(var(--start) + var(--at) * var(--step) - 0.3s) both;
  }

  .rules-finding {
    animation: rules-finding 0.4s cubic-bezier(0.25, 1, 0.5, 1) calc(var(--start) + var(--steps) * var(--step)) both;
  }

  .rules-fill {
    animation: rules-fill 6.5s linear both;
  }

  [data-paused] .rules-fill,
  [data-waiting] .rules-ring,
  [data-waiting] .rules-mark,
  [data-waiting] .rules-step,
  [data-waiting] .rules-rail,
  [data-waiting] .rules-finding {
    animation-play-state: paused;
  }
}

@keyframes rules-leave {
  from {
    opacity: 1;
  }

  to {
    opacity: 0;
  }
}

@keyframes rules-mark {
  from {
    opacity: 0;
    transform: scale(0.5);
  }
}

@keyframes rules-reach {
  from {
    opacity: 0.35;
  }
}

@keyframes rules-rail {
  from {
    transform: scaleY(0);
  }
}

@keyframes rules-finding {
  from {
    opacity: 0;
    transform: translateY(-3px);
  }
}

@keyframes rules-fill {
  from {
    width: 0;
  }
}
</style>
