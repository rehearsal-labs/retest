<template>
  <!-- The opening's picture: one test driving three apps, standing on one edge
       in the order the test visits them, the phone, then the web in Chrome,
       then the desk on the Mac. From a tablet up they share one height, each
       at its own width, so they read as one set; the phone keeps its own
       proportion and the windows take the height it sets. The app the test is
       acting on is fully lit and the other two rest a step dimmer, and the
       edge under them fills as the test crosses each, so the eye follows it
       from one to the next. Under them, one band with the test itself.

       The page is drawn finished, every app on its last screen and the band on
       Retest's report, which is what a reader who asked for less motion, or
       whose browser runs no scripts, keeps; such a reader can replay it once.
       Once the app runs, the scene plays from a clean start while it is in
       view, holds on its result and plays again. On a phone the apps keep
       their size in a row of their own, which follows the test across unless
       the reader moves it. -->
  <figure ref="root" class="retest-stage" :data-fading="fading ? '' : undefined">
    <figcaption class="sr-only">
      One test creates a task on an iPhone simulator, marks it done in Chrome and sees it done in a Mac app.
    </figcaption>

    <div
      ref="row"
      aria-hidden="true"
      class="relative -mx-6 snap-x snap-proximity scroll-px-6 overflow-x-auto px-6 pt-1 pb-2 [scrollbar-width:none]
        md:mx-0 md:overflow-visible md:px-0 md:pb-0 [&::-webkit-scrollbar]:hidden"
      @scroll.passive="onRowScroll"
    >
      <div
        class="grid w-max grid-cols-[10rem_1.5rem_20rem_1.5rem_18rem] md:w-full md:grid-cols-[22fr_1rem_42fr_1rem_35fr]
          lg:grid-cols-[23fr_2rem_68fr_2rem_53fr]"
      >
        <div
          v-for="app in STAGE_APPS"
          :key="app"
          class="row-start-1 snap-center self-end transition-opacity duration-500 ease-out
            motion-reduce:transition-none"
          :class="[COLUMN[app], COLUMN_SHAPE[app], dimmed(app) ? 'opacity-45' : 'opacity-100']"
          :data-stage-app="app"
        >
          <div :class="SIZE[app]">
            <RetestStagePhone v-if="app === 'phone'" :state="scene.phone" />
            <RetestStageWeb v-else-if="app === 'web'" :state="scene.web" />
            <RetestStageDesk v-else :state="scene.desk" />
          </div>
        </div>

        <span
          v-for="segment in SEGMENTS"
          :key="segment.part"
          class="relative row-start-2 mt-3 h-px bg-border lg:mt-4"
          :class="segment.column"
        >
          <span
            class="retest-stage-screen absolute inset-0 origin-left bg-foreground transition-opacity duration-300
              motion-reduce:transition-none"
            :style="{ scale: `${scene.progress[segment.part]} 1` }"
          />
        </span>

        <span
          v-for="app in STAGE_APPS"
          :key="app"
          class="row-start-3 mt-2 flex flex-wrap items-baseline justify-center gap-x-1.5 text-11"
          :class="COLUMN[app]"
        >
          <span
            class="font-mono transition-colors duration-500 motion-reduce:transition-none"
            :class="dimmed(app) ? 'text-muted-foreground' : 'text-foreground'"
          >{{ app }}</span>
          <span class="text-muted-foreground">{{ PLATFORM[app] }}</span>
        </span>
      </div>
    </div>

    <RetestStageStrip
      class="mt-5 lg:mt-6"
      :focus="scene.focus"
      :lines="scene.lines"
      :live="live"
      :reported="scene.reported"
    >
      <template #control>
        <!-- Hidden until the app runs, so a page without scripts offers no
             control that does nothing; it keeps its place meanwhile. -->
        <Button
          class="text-muted-foreground hover:text-foreground"
          :class="mounted ? '' : 'invisible'"
          size="2xs"
          variant="ghost"
          @click="toggle"
        >
          <PauseIcon v-if="!paused" aria-hidden="true" />
          <RotateCcwIcon v-else-if="replays" aria-hidden="true" />
          <PlayIcon v-else aria-hidden="true" />
          <!-- On a phone the band has room for the file name or the words,
               not both, so the words are left for a screen reader. -->
          <span class="sr-only sm:not-sr-only">{{ controlLabel }}</span>
        </Button>
      </template>
    </RetestStageStrip>
  </figure>
</template>

<script setup lang="ts">
import type { StageApp, StageScene } from '~/utils/retest-stage';
import { PauseIcon, PlayIcon, RotateCcwIcon } from '@lucide/vue';
import { STAGE_APPS, STAGE_FLOW_MS, STAGE_LOOP_MS, stageSceneAt } from '~/utils/retest-stage';

/** Where each app stands in the grid; the columns between them hold only the edge. */
const COLUMN: Record<StageApp, string> = { phone: 'col-start-1', web: 'col-start-3', desk: 'col-start-5' };

/** What each app is, under its name. */
const PLATFORM: Record<StageApp, string> = { phone: 'iPhone simulator', web: 'Chrome', desk: 'Mac app' };

// On a phone each app keeps a size its words stay readable at, the windows a
// little lower than the phone. From a tablet up the phone sets the row's height
// at its own proportion and the windows fill it, a little lower on a tablet,
// where their full height would leave them narrower than they are tall.
const COLUMN_SHAPE: Record<StageApp, string> = {
  phone: '',
  web: 'md:relative md:self-stretch',
  desk: 'md:relative md:self-stretch',
};
const WINDOW = 'h-72 md:absolute md:inset-x-0 md:bottom-0 md:h-4/5 md:w-auto lg:h-full';
const SIZE: Record<StageApp, string> = {
  phone: 'h-84 w-40 md:aspect-[46/96] md:h-auto md:w-full',
  web: `w-80 ${WINDOW}`,
  desk: `w-72 ${WINDOW}`,
};

const SEGMENTS: { part: keyof StageScene['progress']; column: string }[] = [
  { part: 'phone', column: 'col-start-1' },
  { part: 'toWeb', column: 'col-start-2' },
  { part: 'web', column: 'col-start-3' },
  { part: 'toDesk', column: 'col-start-4' },
  { part: 'desk', column: 'col-start-5' },
];

/** How long the scene fades before it plays again, and how long the clean start waits to come back. */
const FADE_OUT_MS = 300;
const FADE_IN_AFTER_MS = 250;
/** How long a finished scene the app takes over from still holds before it starts again. */
const TAKEN_OVER_HOLD_MS = 1200;
/** How much of the scene must show before it plays. */
const SEEN = 0.15;

const root = useTemplateRef<HTMLElement>('root');
const row = useTemplateRef<HTMLDivElement>('row');
/** On a phone, whether the row of apps still follows the test; the reader moving it stops that until the next run. */
const following = ref(true);

// The page is drawn at the finished scene; the first client render draws it too.
const time = ref(STAGE_FLOW_MS);
const scene = computed(() => stageSceneAt(time.value));

function dimmed(app: StageApp): boolean {
  return scene.value.active !== null && scene.value.active !== app;
}

/** The reader's own pause, which holds until they press play. */
const paused = ref(false);
/** Whether the reader asked for less motion: the scene then plays only when asked, and only once. */
const still = ref(false);
/** Whether the scene is playing a single run, as it does when a reader who asked for less motion replays it. */
const once = ref(false);
/** Whether the scene has been taken over from the prerendered page. */
const live = ref(false);
const looped = ref(false);
const mounted = useMounted();
const fading = computed(() => time.value > STAGE_LOOP_MS - FADE_OUT_MS
  || (looped.value && time.value < FADE_IN_AFTER_MS));
const replays = computed(() => still.value && time.value >= STAGE_FLOW_MS);
const controlLabel = computed(() => (!paused.value ? 'Pause demo' : replays.value ? 'Replay demo' : 'Play demo'));

const reducedMotion = usePreferredReducedMotion();
const visibility = useDocumentVisibility();
const seen = ref(false);
useIntersectionObserver(root, (entries) => {
  const entry = entries[entries.length - 1];
  seen.value = entry !== undefined && entry.isIntersecting;
}, { threshold: SEEN });

const { pause, resume } = useRafFn(({ delta }) => {
  // A frame after a long gap, as when the tab comes back, moves the scene on by
  // one frame's worth rather than skipping steps.
  const next = time.value + Math.min(delta, 50);
  if (once.value && next >= STAGE_FLOW_MS) {
    time.value = STAGE_FLOW_MS;
    once.value = false;
    paused.value = true;
    return;
  }
  if (next < STAGE_LOOP_MS) {
    time.value = next;
    return;
  }
  looped.value = true;
  following.value = true;
  time.value = next - STAGE_LOOP_MS;
}, { immediate: false });

const playing = computed(() => live.value && !paused.value && seen.value && visibility.value === 'visible');
watch(playing, isPlaying => (isPlaying ? resume() : pause()));

// The opening fades the scene in after its words. When the app is running by
// then, the scene starts clean; a slow app finds it already showing finished,
// so it holds there a moment and fades to the clean start, without a jump.
function alreadyShowing(element: HTMLElement): boolean {
  if (typeof element.getAnimations !== 'function') return performance.now() > 1200;
  const entrance = element.getAnimations().find(animation => animation instanceof CSSAnimation);
  if (entrance === undefined) return true;
  const timing = entrance.effect?.getComputedTiming();
  return Number(timing?.localTime ?? 0) > Number(timing?.delay ?? 0);
}

onMounted(() => {
  // Asked directly: the preference above is only read once the page has mounted.
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    still.value = true;
    paused.value = true;
    return;
  }
  if (root.value) time.value = alreadyShowing(root.value) ? STAGE_LOOP_MS - TAKEN_OVER_HOLD_MS : 0;
  live.value = true;
});

watch(reducedMotion, (preference) => {
  still.value = preference === 'reduce';
  if (!still.value) return;
  paused.value = true;
  once.value = false;
  time.value = STAGE_FLOW_MS;
});

function toggle(): void {
  if (!paused.value) {
    paused.value = true;
    return;
  }
  // Played from the finished scene the run starts at once rather than after
  // the hold, fading to its clean start as a new run does.
  if (time.value >= STAGE_FLOW_MS) {
    looped.value = true;
    time.value = 0;
  }
  once.value = still.value;
  live.value = true;
  paused.value = false;
}

// On a phone the row of apps moves to the one the test is acting on, until the
// reader moves the row themselves; a new run follows again. A run that has
// ended stays on its last app, and the row goes back to the first as the next
// run starts.
const wide = useMediaQuery('(min-width: 48rem)');
/** How long the row's own smooth scroll may take; a scroll after that is the reader's. */
const STEER_MS = 900;
let steeringUntil = 0;

watch(() => scene.value.active, (active) => {
  const container = row.value;
  if (wide.value || !following.value || !live.value || !container) return;
  if (active === null && scene.value.lines.some(state => state !== 'idle')) return;
  const column = container.querySelector<HTMLElement>(`[data-stage-app="${active ?? 'phone'}"]`);
  if (!column) return;
  const left = column.offsetLeft - (container.clientWidth - column.offsetWidth) / 2;
  steeringUntil = performance.now() + STEER_MS;
  container.scrollTo({ left: Math.max(0, left), behavior: 'smooth' });
});

function onRowScroll(): void {
  if (performance.now() > steeringUntil) following.value = false;
}
</script>

<style>
/* Unscoped, because the device drawings are components of their own and the
   names are the stage's own. Every motion here sits behind the reduced-motion
   query; the states they lead to do not. */
.retest-stage[data-fading] .retest-stage-screen {
  opacity: 0;
}

@media (prefers-reduced-motion: no-preference) {
  /* Something the app has just drawn, such as a new view or a saved status. */
  .retest-stage-appear {
    animation: retest-stage-appear 200ms ease-out both;
  }

  /* A finger on a control: a ring that opens out from the control's centre. */
  .retest-stage-touch {
    animation: retest-stage-touch 450ms ease-out both;
  }

  /* The caret in a field being typed into. */
  .retest-stage-caret {
    animation: retest-stage-caret 900ms steps(1) infinite;
  }

  /* Chrome's tab while a page loads. */
  .retest-stage-spin {
    animation: retest-stage-spin 700ms linear infinite;
  }
}

/* Without motion the touch ring is never drawn mid-way. */
@media (prefers-reduced-motion: reduce) {
  .retest-stage-touch {
    display: none;
  }
}

@keyframes retest-stage-appear {
  from {
    opacity: 0;
    transform: translateY(2px);
  }

  to {
    opacity: 1;
    transform: none;
  }
}

@keyframes retest-stage-touch {
  from {
    opacity: 0.9;
    transform: translate(-50%, -50%) scale(0.4);
  }

  to {
    opacity: 0;
    transform: translate(-50%, -50%) scale(1.6);
  }
}

@keyframes retest-stage-caret {
  50% {
    opacity: 0;
  }
}

@keyframes retest-stage-spin {
  to {
    transform: rotate(360deg);
  }
}
</style>
