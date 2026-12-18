<template>
  <!-- The browsers Retest verifies tests in, as tiles with their owners'
       marks. Under them one test is verified in each of the three, as
       Playwright's projects run it, and each tile lights while its run goes.
       It plays while in view, holds the end, and starts again; a reader who
       asked for less motion sees the end, still. -->
  <div ref="frame">
    <RetestChapterStage chapter="platforms" fit>
      <div class="@container">
        <div aria-hidden="true" class="flex flex-col justify-center gap-4 p-4 @lg:aspect-4/3 @lg:gap-5 @lg:p-6">
          <ul class="grid grid-cols-3 gap-2.5">
            <li
              v-for="tile in TILES"
              :key="tile.name"
              class="flex flex-col gap-3 rounded-xl border bg-background p-3 transition duration-300
                motion-reduce:transition-none dark:bg-surface-1"
              :class="tileClass(tile.name)"
            >
              <BrandMark :brandColor="!tile.plain" class="size-6" :class="tile.plain ? 'text-foreground/55' : ''" :name="tile.mark" />
              <span class="text-sm leading-tight font-medium text-foreground">{{ tile.name }}</span>
            </li>
          </ul>

          <!-- One test, verified in each browser in turn. -->
          <div class="rounded-xl border border-border bg-background px-4 py-3 shadow-lg shadow-foreground/5 dark:bg-surface-1">
            <div class="flex items-center justify-between gap-3">
              <p class="flex min-w-0 items-baseline gap-2 text-sm font-medium text-foreground">
                {{ TEST.name }}
                <span class="hidden truncate font-mono text-13 font-normal text-muted-foreground @md:inline">
                  {{ TEST.file }}
                </span>
              </p>
              <span
                class="inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-1 text-13 font-semibold
                  transition-colors duration-300"
                :class="passed ? 'bg-mark-pass text-mark-pass-ink' : 'bg-surface-2 text-muted-foreground'"
              >
                <CheckIcon v-if="passed" class="size-3.5" />
                <LoaderCircleIcon v-else class="size-3.5 animate-spin motion-reduce:animate-none" />
                {{ passed ? TEST.verdict : 'Running' }}
              </span>
            </div>
            <ol class="mt-3 grid gap-2 @min-[34rem]:flex @min-[34rem]:justify-between @min-[34rem]:gap-4">
              <li v-for="(step, index) in STEPS" :key="step.app" class="flex items-start gap-2 @min-[34rem]:whitespace-nowrap">
                <span class="mt-0.5 flex size-4 shrink-0 items-center justify-center">
                  <span v-if="stepState(index) === 'done'" class="flex size-4 items-center justify-center rounded-full bg-mark-pass text-mark-pass-ink">
                    <CheckIcon class="size-2.5" stroke-width="3.5" />
                  </span>
                  <LoaderCircleIcon
                    v-else-if="stepState(index) === 'active'"
                    class="size-4 animate-spin text-amber-500 motion-reduce:animate-none"
                  />
                  <span v-else class="size-3.5 rounded-full border border-dashed border-border-strong" />
                </span>
                <span
                  class="min-w-0 text-sm leading-snug transition-colors duration-300"
                  :class="stepState(index) === 'waiting' ? 'text-muted-foreground' : 'text-foreground'"
                >
                  <span class="font-mono text-13 text-muted-foreground">{{ step.app }}</span>
                  {{ step.does }}
                </span>
              </li>
            </ol>
          </div>
        </div>
      </div>
    </RetestChapterStage>
  </div>
</template>

<script setup lang="ts">
import type { BrandIconKey } from '~/utils/brand-icons';
import { CheckIcon, LoaderCircleIcon } from '@lucide/vue';

type Tile = { name: string; mark: BrandIconKey; plain?: boolean };

// The three browsers the beta verifies tests in (README.md, Requirements).
// The set of marks has none for Chromium or WebKit: Chromium draws Chrome's
// mark without its colour, and WebKit Safari's, the browser built on it.
const TILES: Tile[] = [
  { name: 'Chromium', mark: 'googlechrome', plain: true },
  { name: 'Firefox', mark: 'firefoxbrowser' },
  { name: 'WebKit', mark: 'safari' },
];

// One test in Playwright's three browser projects; the report names the
// project after each test, as in "(chromium)".
const TEST = { name: 'adds a lamp to the cart', file: 'tests/cart.spec.ts', verdict: 'Real pass' } as const;
const STEPS = [
  { app: 'chromium', does: 'real pass', tile: 'Chromium' },
  { app: 'firefox', does: 'real pass', tile: 'Firefox' },
  { app: 'webkit', does: 'real pass', tile: 'WebKit' },
] as const;

/** The moments of one play, in milliseconds. */
const AT = { first: 600, each: 1700, end: 8600 } as const;
const PASSED_AT = AT.first + STEPS.length * AT.each;

const frame = useTemplateRef<HTMLElement>('frame');
const reducedMotion = usePreferredReducedMotion();
const { time, ended, replay } = useDemoClock({ duration: AT.end, target: frame });

watch(ended, (isEnded) => {
  if (isEnded && reducedMotion.value !== 'reduce') replay();
});

const passed = computed(() => time.value >= PASSED_AT);

function stepState(index: number): 'waiting' | 'active' | 'done' {
  const from = AT.first + index * AT.each;
  if (time.value >= from + AT.each) return 'done';
  return time.value >= from ? 'active' : 'waiting';
}

// A tile lights while its step runs; once the test passes, its three tiles
// keep a quiet ring.
function tileClass(name: string): string {
  const index = STEPS.findIndex(step => step.tile === name);
  if (index === -1) return 'border-border';
  if (stepState(index) === 'active') return 'border-amber-500 ring-4 ring-amber-500/15 dark:border-amber-400';
  return passed.value ? 'border-amber-500/50 dark:border-amber-400/50' : 'border-border';
}
</script>
