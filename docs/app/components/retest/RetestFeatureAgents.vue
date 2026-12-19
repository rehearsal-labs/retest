<template>
  <!-- The coding agents card's picture: the four agents the opening names, on
       lit plates in an arch over one dark terminal line, `npx retest verify`,
       with a thin line from each plate into it, so every agent ends at the
       same command. The lines draw into the command the first time the picture
       is seen; with less motion asked for it stands finished. -->
  <div
    ref="root"
    aria-hidden="true"
    class="agents-picture relative flex h-20 w-full justify-center text-sky-500 dark:text-sky-400"
    :data-waiting="waiting ? '' : undefined"
  >
    <div class="agents-light absolute top-1/2 left-1/2 h-36 w-80 -translate-1/2" />

    <div class="relative h-20 w-64 shrink-0">
      <svg class="absolute inset-0 overflow-visible" fill="none" :viewBox="`0 0 ${WIDTH} ${HEIGHT}`">
        <defs>
          <linearGradient :id="`${id}-wire`" gradientUnits="userSpaceOnUse" x1="0" x2="0" :y1="WIRE_TOP" :y2="SLAB.y">
            <stop offset="0" stop-color="currentColor" stop-opacity="0.15" />
            <stop offset="1" stop-color="currentColor" stop-opacity="0.85" />
          </linearGradient>
        </defs>
        <path
          v-for="(plate, index) in PLATES"
          :key="plate.agent"
          class="agents-wire"
          :d="wire(plate, index)"
          pathLength="1"
          :stroke="`url(#${id}-wire)`"
          :style="{ '--order': index }"
          stroke-linecap="round"
          stroke-width="1.25"
        />
      </svg>

      <span
        v-for="(plate, index) in PLATES"
        :key="plate.agent"
        class="agents-plate absolute flex items-center justify-center rounded-xl"
        :style="{
          'left': `${plate.x - PLATE / 2}px`,
          'top': `${plate.y - PLATE / 2}px`,
          'width': `${PLATE}px`,
          'height': `${PLATE}px`,
          '--order': index,
        }"
      >
        <BrandMark brandColor class="size-5" :name="plate.agent" />
      </span>

      <span
        class="agents-slab absolute flex items-center justify-center gap-2 rounded-lg border border-zinc-800 bg-zinc-950
          font-mono text-xs text-zinc-200"
        :style="{ left: `${SLAB.x}px`, top: `${SLAB.y}px`, width: `${SLAB.width}px`, height: `${SLAB.height}px` }"
      >
        <span class="text-sky-400">$</span>npx retest verify
      </span>
    </div>
  </div>
</template>

<script setup lang="ts">
import type { BrandIconKey } from '~/utils/brand-icons';

interface Plate {
  agent: BrandIconKey;
  x: number;
  y: number;
}

/** The composition's own box, in pixels; it sits in the middle of the band. */
const WIDTH = 256;
const HEIGHT = 80;
const PLATE = 36;

const SLAB = { x: 40, y: 52, width: 176, height: 28 };

/** Claude Code, Codex, Grok Build (Cursor's cube) and Antigravity, as the opening shows them, in a low arch. */
const PLATES: Plate[] = [
  { agent: 'claude', x: 24, y: 24 },
  { agent: 'openai', x: 96, y: 18 },
  { agent: 'cursor', x: 160, y: 18 },
  { agent: 'antigravity', x: 232, y: 24 },
];

/** Where the lines leave the plates, for the gradient that brightens them towards the command. */
const WIRE_TOP = 36;

/** Where each line meets the command's top edge: close together, so they gather. */
const LANDINGS = [104, 120, 136, 152];

/** From the bottom of a plate down into the command, as one soft curve. */
function wire(plate: Plate, index: number): string {
  const start = { x: plate.x, y: plate.y + PLATE / 2 };
  const end = { x: LANDINGS[index] ?? plate.x, y: SLAB.y };
  const middle = (start.y + end.y) / 2;
  return `M${start.x} ${start.y} C${start.x} ${middle} ${end.x} ${middle} ${end.x} ${end.y}`;
}

const id = useId();

// The prerendered page and a reader who asked for less motion see it settled.
// Otherwise the lines wait undrawn until the picture is first seen.
const root = useTemplateRef<HTMLElement>('root');
const waiting = ref(false);

onMounted(() => {
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  waiting.value = true;
});

const { stop } = useIntersectionObserver(root, (entries) => {
  if (!waiting.value || !entries.some(entry => entry.isIntersecting)) return;
  stop();
  requestAnimationFrame(() => {
    waiting.value = false;
  });
}, { threshold: 0.6 });
</script>

<style scoped>
/* The card's blue, pooled behind the arch and the command. */
.agents-light {
  background: radial-gradient(closest-side, color-mix(in oklab, currentColor 20%, transparent), transparent);
}

.dark .agents-light {
  background: radial-gradient(closest-side, color-mix(in oklab, currentColor 22%, transparent), transparent);
}

.agents-plate {
  background: linear-gradient(180deg, var(--card), color-mix(in oklab, var(--card) 93%, var(--foreground)));
  box-shadow:
    inset 0 1px 0 rgb(255 255 255 / 0.9),
    0 0 0 1px var(--border),
    0 8px 18px -8px color-mix(in oklab, currentColor 45%, transparent),
    0 1px 3px rgb(0 0 0 / 0.06);
}

.dark .agents-plate {
  background: linear-gradient(180deg, oklch(0.26 0 0), oklch(0.17 0 0));
  box-shadow:
    inset 0 1px 0 rgb(255 255 255 / 0.14),
    inset 0 0 0 1px rgb(255 255 255 / 0.06),
    0 0 0 1px rgb(0 0 0 / 0.6),
    0 10px 22px -10px color-mix(in oklab, currentColor 55%, transparent);
}

/* The command is the dark editor of the rules card, lit from the lines that
   reach it. */
.agents-slab {
  box-shadow:
    inset 0 1px 0 rgb(255 255 255 / 0.08),
    0 0 0 1px color-mix(in oklab, currentColor 18%, transparent),
    0 10px 26px -8px color-mix(in oklab, currentColor 50%, transparent);
}

.agents-wire {
  stroke-dasharray: 1;
  stroke-dashoffset: 0;
}

@media (prefers-reduced-motion: no-preference) {
  .agents-plate {
    transition:
      transform 0.6s cubic-bezier(0.22, 1, 0.36, 1) calc(var(--order) * 70ms),
      opacity 0.6s cubic-bezier(0.22, 1, 0.36, 1) calc(var(--order) * 70ms);
  }

  .agents-wire {
    transition: stroke-dashoffset 0.7s cubic-bezier(0.65, 0, 0.35, 1) calc(0.3s + var(--order) * 70ms);
  }

  .agents-slab {
    transition:
      opacity 0.5s ease,
      box-shadow 0.6s ease 0.85s;
  }

  [data-waiting] .agents-plate {
    opacity: 0;
    transform: translateY(6px);
  }

  [data-waiting] .agents-wire {
    stroke-dashoffset: 1;
  }

  [data-waiting] .agents-slab {
    opacity: 0.6;
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 0.08);
  }
}
</style>
