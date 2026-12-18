<template>
  <!-- Four tests that pass, one for each of the beta's rules, one at a
       time: the app doing what the test met, then Retest's card with the
       step at fault, the verdict, the rule's name and Retest's finding in its
       own words. Three prove nothing; the save the test answered itself is
       incomplete, as the beta says. A scene runs about five seconds; the dots pick one, and a
       pointer over the picture lets the scene finish and holds it. It plays
       only in view; with less motion asked for, each scene shows its end.
       Every scene is in the page, the others hidden, so nothing moves when
       one changes. The panels sit side by side on a wide stage, stacked on a
       narrow one. -->
  <div ref="frame" @pointerenter="hold" @pointerleave="release">
    <RetestChapterStage chapter="rules" fit>
      <div class="@container">
        <div
          class="mx-auto grid max-w-3xl content-center gap-3 p-4 @lg:aspect-4/3 @lg:grid-cols-[minmax(0,0.92fr)_minmax(0,1.08fr)]
            @lg:items-center @lg:p-5"
        >
          <RetestSceneWindow address="localhost">
            <div ref="screen" aria-hidden="true" class="relative grid">
              <!-- A checkout the test pays on, with nothing checked after. -->
              <div class="relative col-start-1 row-start-1 px-5 py-5" :class="view(0)">
                <p class="text-lg font-semibold text-foreground">Checkout</p>
                <div class="mt-3 flex justify-between text-sm text-foreground"><span>Desk lamp</span><span>$48.00</span></div>
                <div class="mt-1.5 flex justify-between text-sm text-muted-foreground"><span>Shipping</span><span>Free</span></div>
                <span
                  class="mt-5 flex h-10 items-center rounded-lg bg-primary px-4 text-sm font-medium text-primary-foreground transition-opacity
                    duration-200"
                  :class="saving(0) ? 'opacity-60' : ''"
                  data-stage-target="pay"
                >
                  {{ saving(0) ? 'Paying' : 'Pay now' }}
                </span>
              </div>

              <!-- A save and what the page says after it: "Saved" from the
                   test's own route, or the app's own "Could not save". -->
              <div v-for="form in FORMS" :key="form.scene" class="col-start-1 row-start-1 px-5 py-5" :class="view(form.scene)">
                <p class="text-lg font-semibold text-foreground">{{ form.title }}</p>
                <div class="mt-3 flex gap-2">
                  <span class="flex h-10 min-w-0 flex-1 items-center truncate rounded-lg border border-border px-3 text-sm text-foreground">{{ form.value }}</span>
                  <span
                    class="flex h-10 w-16 shrink-0 items-center justify-center rounded-lg bg-primary text-sm font-medium text-primary-foreground"
                    :class="saving(form.scene) ? 'opacity-60' : ''"
                    :data-stage-target="`save-${form.scene}`"
                  >{{ saving(form.scene) ? 'Saving' : 'Save' }}</span>
                </div>
                <p class="mt-4 flex h-7 items-center">
                  <span
                    v-if="moment(form.scene, 'answer')"
                    class="inline-flex items-center gap-1.5 rounded-md px-1.5 py-0.5 text-sm font-medium outline-offset-2"
                    :class="[form.saved ? 'text-mark-pass-text' : 'text-mark-fail-text', moment(form.scene, 'found') ? 'outline-2 outline-mark-fail outline-dashed' : '']"
                  ><component :is="form.saved ? CheckIcon : CircleAlertIcon" class="size-4" />{{ form.said }}</span>
                </p>
              </div>

              <!-- Remove shows 0 at once; the server's answer puts the lamp back. -->
              <div class="col-start-1 row-start-1 px-5 py-5" :class="view(2)">
                <div class="flex items-center justify-between">
                  <p class="text-lg font-semibold text-foreground">Cart</p>
                  <span
                    class="flex h-7 min-w-7 items-center justify-center rounded-full px-2 text-13 font-semibold tabular-nums transition-colors
                      duration-300"
                    :class="saving(2) ? 'bg-surface-2 text-foreground' : 'bg-foreground text-background'"
                  >{{ saving(2) ? 0 : 1 }}</span>
                </div>
                <div
                  class="mt-3 flex items-center gap-3 rounded-lg border border-border px-3 py-2.5 text-sm text-foreground transition-opacity
                    duration-300"
                  :class="saving(2) ? 'opacity-40' : ''"
                >
                  <span class="min-w-0 flex-1 truncate">Desk lamp</span>
                  <span class="rounded-md border border-border px-2 py-1 text-13" data-stage-target="remove">Remove</span>
                </div>
                <span
                  class="mt-3 inline-flex items-center gap-2 rounded-md bg-surface-2 px-2.5 py-1 font-mono text-13 text-muted-foreground
                    transition-opacity duration-200"
                  :class="moment(2, 'press') ? 'opacity-100' : 'opacity-0'"
                >
                  <LoaderCircleIcon v-if="!moment(2, 'answer')" class="size-3.5 animate-spin motion-reduce:animate-none" />
                  <CheckIcon v-else class="size-3.5" />
                  POST /api/cart
                </span>
              </div>

              <RetestStagePointer :container="screen" :pressed="pressed" :target="pointing" />
            </div>
          </RetestSceneWindow>

          <RetestSceneCard :file="scene.file">
            <div class="grid grid-cols-[minmax(0,1fr)]">
              <div
                v-for="(item, index) in SCENES"
                :key="item.label"
                :aria-hidden="index !== active"
                class="col-start-1 row-start-1"
                :class="view(index)"
              >
                <div class="mt-4 flex items-start justify-between gap-3">
                  <p class="min-w-0 text-base leading-snug font-semibold text-pretty text-foreground">{{ item.test }}</p>
                  <span
                    class="inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-13 font-semibold transition-colors duration-300"
                    :class="moment(index, 'judged') ? TONES[item.verdict].pill : 'bg-surface-2 text-muted-foreground'"
                  >
                    <component :is="TONES[item.verdict].icon" v-if="moment(index, 'judged')" aria-hidden="true" class="size-3.5" />
                    <LoaderCircleIcon v-else aria-hidden="true" class="size-3.5 animate-spin motion-reduce:animate-none" />
                    {{ moment(index, 'judged') ? TONES[item.verdict].label : 'Running' }}
                  </span>
                </div>
                <p class="mt-3 flex items-center gap-2">
                  <code class="rounded-md bg-surface-2 px-2 py-1 font-mono text-13 text-foreground">{{ item.step }}</code>
                  <CheckIcon v-if="index === 2 && moment(2, 'checked')" aria-hidden="true" class="size-4 text-mark-pass-text" stroke-width="3" />
                </p>
                <div
                  class="mt-4 border-l-2 pl-3 transition-opacity duration-300 motion-reduce:transition-none"
                  :class="[TONES[item.verdict].border, moment(index, 'judged') ? 'opacity-100' : 'opacity-0']"
                >
                  <p class="text-13 font-semibold" :class="TONES[item.verdict].text">{{ item.rule }}</p>
                  <p class="mt-1 text-sm leading-snug text-foreground">{{ item.said }}</p>
                </div>
              </div>
            </div>
          </RetestSceneCard>

          <div class="flex justify-center gap-1 @lg:col-span-2">
            <button
              v-for="(item, index) in SCENES"
              :key="item.label"
              :aria-current="index === active"
              :aria-label="`Show: ${item.label}`"
              class="group flex h-6 items-center px-1 focus-visible:outline-2 focus-visible:outline-primary"
              type="button"
              @click="pick(index)"
            >
              <span
                class="relative block h-1.5 overflow-hidden rounded-full transition-[width] duration-300 motion-reduce:transition-none"
                :class="index === active ? 'w-7 bg-foreground/15' : 'w-1.5 bg-foreground/25 group-hover:bg-foreground/50'"
              >
                <span v-if="index === active" class="absolute inset-y-0 left-0 rounded-full bg-foreground/60" :style="{ width: `${(local / SCENE) * 100}%` }" />
              </span>
            </button>
          </div>
        </div>
      </div>
    </RetestChapterStage>
  </div>
</template>

<script setup lang="ts">
import type { Component } from 'vue';
import { CheckIcon, CircleAlertIcon, CircleDashedIcon, LoaderCircleIcon } from '@lucide/vue';

type Moment = 'press' | 'answer' | 'found' | 'checked' | 'judged';
type Scene = { label: string; file: string; test: string; step: string; rule: string; said: string; verdict: Verdict; at: Partial<Record<Moment, number>> & { judged: number } };

// One scene for each of the beta's four rules (docs/rules.md), each rule's
// name as its heading there, and Retest's finding and verdict as the report
// prints them.
const SCENES: [Scene, ...Scene[]] = [
  {
    label: 'A test with no check', file: 'checkout.spec.ts', test: 'pays for an order',
    step: 'await pay.click()', rule: 'The test checks nothing',
    said: 'Retest saw no Playwright check in the test body.', verdict: 'nothing',
    at: { press: 1000, answer: 1600, judged: 2300 },
  },
  {
    label: 'A save the test answered itself', file: 'tasks.spec.ts', test: 'saves a task',
    step: 'route.fulfill({ status: 201 })', rule: 'The test answered a save itself',
    said: 'A test route supplied the POST response. Retest cannot tell whether the app handled the save.',
    verdict: 'incomplete',
    at: { press: 1000, answer: 1600, found: 2000, judged: 2300 },
  },
  {
    label: 'A check before the answer', file: 'cart.spec.ts', test: 'removes a lamp',
    step: 'toHaveText(\'0\')', rule: 'A check passed before the app answered',
    said: 'The check at line 6 passed before the app answered POST. After the answer the check no longer holds.',
    verdict: 'nothing',
    at: { press: 1000, checked: 1300, answer: 2200, judged: 2500 },
  },
  {
    label: 'A failed check inside try', file: 'profile.spec.ts', test: 'saves a name',
    step: 'try { … } catch {}', rule: 'A check failed and the test still passed',
    said: 'The check at line 8 failed and the test still passed.', verdict: 'nothing',
    at: { press: 1000, answer: 1600, judged: 2200 },
  },
];

// The two scenes whose app is a form: the save the test answered itself,
// which the page shows as saved, and the save that fails.
const FORMS = [
  { scene: 1, title: 'Tasks', value: 'Book flights', said: 'Saved', saved: true },
  { scene: 3, title: 'Profile', value: 'Ada Lovelace', said: 'Could not save', saved: false },
];

// Every scene ends on the one verdict its rule gives.
type Verdict = 'nothing' | 'incomplete';
const TONES: Record<Verdict, { label: string; icon: Component; pill: string; border: string; text: string }> = {
  nothing: { label: 'Proves nothing', icon: CircleAlertIcon, pill: 'bg-mark-fail text-mark-fail-ink', border: 'border-mark-fail', text: 'text-mark-fail-text' },
  incomplete: { label: 'Incomplete', icon: CircleDashedIcon, pill: 'bg-mark-block text-mark-block-ink', border: 'border-mark-block', text: 'text-mark-block-text' },
};

/** How long a scene runs, and when the pointer sets off for what the test acts on. */
const SCENE = 5500;
const POINT = 300;

const frame = useTemplateRef<HTMLElement>('frame');
const screen = useTemplateRef<HTMLElement>('screen');
const reducedMotion = usePreferredReducedMotion();
const { time, ended, play, pause, seek, replay } = useDemoClock({ duration: SCENES.length * SCENE, target: frame });

const active = computed(() => Math.min(SCENES.length - 1, Math.floor(time.value / SCENE)));
const local = computed(() => Math.min(SCENE, time.value - active.value * SCENE));
const scene = computed(() => SCENES[active.value] ?? SCENES[0]);

/** Whether a scene has reached one of its moments. A scene not showing is drawn at its end, so one fading out keeps its verdict. */
function moment(index: number, name: Moment): boolean {
  const at = SCENES[index]?.at[name];
  if (at === undefined) return false;
  return (index === active.value ? local.value : SCENE) >= at;
}

function view(index: number): string {
  return index === active.value ? 'opacity-100 transition-opacity duration-300' : 'invisible opacity-0';
}

function saving(index: number): boolean {
  return moment(index, 'press') && !moment(index, 'answer');
}

const pressed = computed(() => {
  const at = scene.value.at.press;
  return at !== undefined && local.value >= at && local.value < at + 160;
});
const pointing = computed(() => {
  const judged = scene.value.at.judged;
  if (local.value < POINT || local.value >= judged) return null;
  return ['pay', 'save-1', 'remove', 'save-3'][active.value] ?? null;
});

// A pointer over the picture lets the scene it is on finish, then holds it.
const holding = ref(false);
const heldScene = ref(0);

watch(time, (now) => {
  if (!holding.value) return;
  const end = (heldScene.value + 1) * SCENE - 1;
  if (now < end) return;
  pause();
  seek(end);
});

watch(ended, (isEnded) => {
  if (isEnded && !holding.value && reducedMotion.value !== 'reduce') replay();
});

function hold(event: PointerEvent) {
  if (event.pointerType !== 'mouse') return;
  holding.value = true;
  heldScene.value = active.value;
}

function release(event: PointerEvent) {
  if (event.pointerType !== 'mouse') return;
  holding.value = false;
  if (reducedMotion.value !== 'reduce') play();
}

function pick(index: number) {
  heldScene.value = index;
  if (reducedMotion.value === 'reduce') {
    seek((index + 1) * SCENE - 1);
    return;
  }
  seek(index * SCENE);
  play();
}
</script>
