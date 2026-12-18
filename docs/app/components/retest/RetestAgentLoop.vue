<template>
  <!-- The coding-agent loop in three beats, one after another. Skill: the
       package ships one skill any coding agent can read, and each agent
       lights as the skill's three parts check off. Finding: Retest says a
       test still passed with its click skipped, and the agent, outside
       Retest's card, says what it will change. Fix: the test keeps its check
       that held either way and gets the one it lacked, and the run that
       follows gives it a real pass. The names above are buttons that show a
       beat. It plays
       while in view, holds the end, and starts again; a reader who asked for
       less motion sees the last beat, still. -->
  <div ref="frame">
    <RetestChapterStage chapter="agents" fit>
      <div class="@container">
        <div class="flex flex-col justify-center gap-4 p-4 @lg:aspect-4/3 @lg:p-6">
          <div aria-label="Show a step" class="flex self-center rounded-full border border-border bg-surface-1 p-0.5" role="group">
            <button
              v-for="(beat, index) in BEATS"
              :key="beat.name"
              :aria-pressed="index === current"
              class="rounded-full px-3 py-1 text-13 font-medium transition-colors"
              :class="index === current ? 'bg-background text-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground'"
              type="button"
              @click="show(index)"
            >
              {{ beat.name }}
            </button>
          </div>

          <div aria-hidden="true" class="grid grid-cols-1">
            <!-- Skill: four agents joined to the skill Retest ships. -->
            <div class="col-start-1 row-start-1 flex flex-col justify-center" :class="beatClass(0)">
              <div class="grid items-center gap-3 @md:grid-cols-[minmax(0,1fr)_3rem_10.5rem] @md:gap-0">
                <ul class="grid gap-2 @md:gap-0">
                  <li v-for="(agent, index) in AGENTS" :key="agent.mark" class="min-w-0 @md:py-1">
                    <div
                      class="flex items-center gap-2.5 rounded-lg border border-border bg-background px-3 py-2 transition-opacity
                        duration-300"
                      :class="agentLit(index) ? 'opacity-100' : 'opacity-45'"
                    >
                      <BrandMark :brandColor="agentLit(index)" class="size-5 shrink-0" :name="agent.mark" />
                      <span class="min-w-0">
                        <span class="block truncate text-sm font-medium text-foreground">{{ agent.name }}</span>
                      </span>
                    </div>
                  </li>
                </ul>
                <svg class="hidden size-full @md:block" preserveAspectRatio="none" viewBox="0 0 100 100">
                  <path
                    v-for="(agent, index) in AGENTS"
                    :key="agent.mark"
                    class="transition-colors duration-300"
                    :class="agentLit(index) ? 'text-sky-500' : 'text-border-strong'"
                    :d="`M0 ${12.5 + index * 25} C55 ${12.5 + index * 25} 45 50 100 50`"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="1.5"
                    vector-effect="non-scaling-stroke"
                  />
                </svg>
                <div class="rounded-xl border border-border bg-background p-4 shadow-lg shadow-foreground/5">
                  <p class="flex items-center gap-2 text-sm font-semibold text-foreground">
                    <RehearsalLogo class="size-4" />
                    Retest
                  </p>
                  <ul class="mt-3 space-y-2">
                    <li v-for="part in PARTS" :key="part.name" class="flex items-center justify-between gap-2 text-sm text-foreground">
                      {{ part.name }}
                      <span
                        class="flex size-5 items-center justify-center rounded-full transition-colors duration-300"
                        :class="local(0) >= part.at ? 'bg-mark-pass text-mark-pass-ink' : 'border border-dashed border-border-strong'"
                      >
                        <CheckIcon v-if="local(0) >= part.at" class="size-3" stroke-width="3" />
                      </span>
                    </li>
                  </ul>
                </div>
              </div>
              <p class="mt-4 text-center font-mono text-13 text-muted-foreground">
                node_modules/retest/skill/SKILL.md
              </p>
            </div>

            <!-- Finding: a test that still passed with its click skipped, in the
                 report's words, and the next step. -->
            <div class="col-start-1 row-start-1 flex flex-col justify-center gap-3" :class="beatClass(1)">
              <RetestSceneCard file="tests/cart.spec.ts">
                <div class="mt-4 flex items-center justify-between gap-3">
                  <p class="text-lg font-semibold text-foreground">
                    adds a lamp to the cart
                  </p>
                  <span
                    class="shrink-0 rounded-full px-2.5 py-1 text-13 font-semibold transition-colors duration-300"
                    :class="local(1) >= AT.found ? 'bg-mark-fail text-mark-fail-ink' : 'bg-surface-2 text-muted-foreground'"
                  >{{ local(1) >= AT.found ? 'Proves nothing' : 'Running' }}</span>
                </div>
                <div class="transition duration-300" :class="local(1) >= AT.found ? 'opacity-100' : 'translate-y-1 opacity-0'">
                  <p class="mt-4 text-13">
                    <span class="rounded-md bg-surface-2 px-1.5 py-0.5 font-medium text-foreground">Skipped action</span>
                  </p>
                  <p class="mt-3 text-pretty text-sm leading-relaxed text-muted-foreground">
                    The test still passed when the click at line 5 was skipped.
                  </p>
                </div>
              </RetestSceneCard>
              <div
                class="rounded-lg border-l-2 border-sky-500 bg-sky-500/8 px-3.5 py-2.5 transition duration-300"
                :class="local(1) >= AT.next ? 'opacity-100' : 'translate-y-1 opacity-0'"
              >
                <p class="flex items-center gap-1.5 text-13 font-medium text-sky-700 dark:text-sky-300">
                  <BotIcon class="size-3.5" />
                  Agent
                </p>
                <p class="mt-1 text-sm text-foreground">
                  I'll add a check that the cart count changes after the click.
                </p>
              </div>
            </div>

            <!-- Fix: the check the test lacked, then the verdict of the next run. -->
            <div class="col-start-1 row-start-1 flex flex-col justify-center gap-3" :class="beatClass(2)">
              <p
                class="rounded-lg border border-border bg-background px-3.5 py-2.5 font-mono text-13 leading-relaxed
                  wrap-anywhere text-foreground shadow-sm"
              >
                <span class="text-muted-foreground">await</span> add.click()<br><span
                  class="text-muted-foreground"
                >await</span> expect(heading).toBeVisible()<br><span
                  class="-mx-1 box-decoration-clone rounded-sm bg-mark-pass/12 px-1 break-normal text-mark-pass-text transition-opacity
                    duration-300"
                  :class="local(2) >= AT.written ? 'opacity-100' : 'opacity-0'"
                ><span class="text-muted-foreground">await</span> expect(count)<wbr>.toHaveText('1')</span>
              </p>
              <RetestSceneCard file="tests/cart.spec.ts">
                <div class="mt-3 flex flex-wrap items-center justify-between gap-2">
                  <span class="text-sm font-medium text-foreground">adds a lamp to the cart</span>
                  <span
                    class="inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-13 font-semibold transition-colors duration-300"
                    :class="local(2) >= AT.verdict ? 'bg-mark-pass text-mark-pass-ink' : 'bg-surface-2 text-muted-foreground'"
                  >
                    <CheckIcon v-if="local(2) >= AT.verdict" class="size-3.5" />
                    {{ local(2) >= AT.verdict ? 'Real pass' : 'Running' }}
                  </span>
                </div>
              </RetestSceneCard>
            </div>
          </div>
        </div>
      </div>
    </RetestChapterStage>
  </div>
</template>

<script setup lang="ts">
import type { BrandIconKey } from '~/utils/brand-icons';
import { BotIcon, CheckIcon } from '@lucide/vue';

const BEATS = [{ name: 'Skill' }, { name: 'Finding' }, { name: 'Fix' }] as const;

/** How long each beat plays, in milliseconds, and the moments within one. */
const BEAT = 5200;
const AT = {
  skill: 500,
  agent: 900,
  agentEach: 450,
  found: 500,
  next: 1700,
  written: 700,
  verdict: 2400,
} as const;

// The four agents the opening names, Grok Build drawn with Cursor's cube.
// Any agent that runs a command can read the skill the package ships.
const AGENTS = [
  { mark: 'claude', name: 'Claude Code' },
  { mark: 'openai', name: 'Codex' },
  { mark: 'cursor', name: 'Grok Build' },
  { mark: 'antigravity', name: 'Antigravity' },
] satisfies { mark: BrandIconKey; name: string }[];

// The skill's three parts (skill/SKILL.md), checked off as the agents light.
const PARTS = [
  { name: 'When to run it', at: AT.skill },
  { name: 'What each verdict means', at: AT.agent },
  { name: 'How to fix a test', at: AT.agent + 3 * AT.agentEach },
];

const frame = useTemplateRef<HTMLElement>('frame');
const reducedMotion = usePreferredReducedMotion();
const { time, ended, playing, play, seek, replay } = useDemoClock({ duration: BEATS.length * BEAT, target: frame });

watch(ended, (isEnded) => {
  if (isEnded && reducedMotion.value !== 'reduce') replay();
});

const current = computed(() => Math.min(BEATS.length - 1, Math.floor(time.value / BEAT)));

/** Milliseconds into a beat. */
const local = (beat: number): number => time.value - beat * BEAT;

function beatClass(beat: number): string {
  return beat === current.value ? 'opacity-100 transition-opacity duration-500' : 'pointer-events-none opacity-0 transition-opacity duration-500';
}

// A beat pressed plays from its start; with less motion it shows settled.
function show(beat: number) {
  if (reducedMotion.value === 'reduce') {
    seek((beat + 1) * BEAT - 1);
    return;
  }
  seek(beat * BEAT);
  if (!playing.value) play();
}

const agentLit = (index: number): boolean => local(0) >= AT.agent + index * AT.agentEach;
</script>
