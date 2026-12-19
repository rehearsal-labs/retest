<template>
  <!-- The Playwright card's picture: the Playwright mask on a lit plate, held
       in front of two sheets of a project's own code, a test on the left and
       the config on the right, turned back in depth and fading out. The code
       is drawn as coloured lines, so it reads as any project's files rather
       than one named file. The sheets slide out from behind the plate the
       first time the picture is seen; with less motion asked for it stands
       finished. -->
  <div
    ref="root"
    aria-hidden="true"
    class="playwright-picture relative h-20 w-full text-emerald-500 dark:text-emerald-400"
    :data-waiting="waiting ? '' : undefined"
  >
    <div class="playwright-light absolute top-1/2 left-1/2 h-36 w-72 -translate-1/2" />

    <template v-for="sheet in SHEETS" :key="sheet.side">
      <!-- Another file of the project behind each sheet, its top edge showing. -->
      <div
        class="playwright-sheet playwright-sheet-back absolute top-0.5 h-17.5 w-34 rounded-lg"
        :class="`playwright-sheet-${sheet.side}`"
      />
      <!-- The right sheet's code starts clear of the plate that covers its near edge. -->
      <div
        class="playwright-sheet absolute top-2 flex h-17.5 w-34 flex-col gap-1.5 rounded-lg p-2"
        :class="[`playwright-sheet-${sheet.side}`, { 'pl-9': sheet.side === 'right' }]"
      >
        <div class="flex items-center gap-1.5">
          <component :is="sheet.icon" class="size-3 text-muted-foreground" />
          <span class="h-0.75 w-9 rounded-full bg-foreground/20" />
        </div>
        <div class="flex flex-col gap-1.25">
          <div
            v-for="(line, index) in sheet.lines"
            :key="index"
            class="flex gap-1"
            :style="{ paddingInlineStart: `${line.indent * 6}px` }"
          >
            <span
              v-for="(token, at) in line.tokens"
              :key="at"
              class="h-0.75 rounded-full"
              :class="TONE[token.tone]"
              :style="{ width: `${token.width}px` }"
            />
          </div>
        </div>
      </div>
    </template>

    <div class="absolute inset-0 flex items-center justify-center">
      <span class="playwright-plate relative flex size-16 items-center justify-center rounded-2xl">
        <BrandMark brandColor class="playwright-mark size-10" name="playwright" />
      </span>
    </div>
  </div>
</template>

<script setup lang="ts">
import { FileCodeIcon, FileCogIcon } from '@lucide/vue';

type Tone = 'keyword' | 'function' | 'string' | 'property' | 'number' | 'punctuation';

interface Line {
  indent: number;
  tokens: { tone: Tone; width: number }[];
}

const TONE: Record<Tone, string> = {
  keyword: 'bg-code-keyword/70',
  function: 'bg-code-function/70',
  string: 'bg-code-string/70',
  property: 'bg-code-property/60',
  number: 'bg-code-number/70',
  punctuation: 'bg-code-punctuation/40',
};

/** A test's shape: `test(...)`, a visit, a click and a check, then the close. */
const TEST_LINES: Line[] = [
  { indent: 0, tokens: [{ tone: 'function', width: 14 }, { tone: 'string', width: 30 }, { tone: 'keyword', width: 12 }] },
  { indent: 1, tokens: [{ tone: 'keyword', width: 12 }, { tone: 'property', width: 12 }, { tone: 'function', width: 12 }, { tone: 'string', width: 8 }] },
  { indent: 1, tokens: [{ tone: 'keyword', width: 12 }, { tone: 'function', width: 26 }, { tone: 'string', width: 22 }] },
  { indent: 1, tokens: [{ tone: 'function', width: 16 }, { tone: 'property', width: 14 }, { tone: 'number', width: 6 }] },
  { indent: 0, tokens: [{ tone: 'punctuation', width: 6 }] },
];

/** A config's shape: `defineConfig({`, a folder, the projects, the close. */
const CONFIG_LINES: Line[] = [
  { indent: 0, tokens: [{ tone: 'keyword', width: 22 }, { tone: 'function', width: 26 }] },
  { indent: 1, tokens: [{ tone: 'property', width: 16 }, { tone: 'string', width: 20 }] },
  { indent: 1, tokens: [{ tone: 'property', width: 18 }, { tone: 'punctuation', width: 4 }] },
  { indent: 2, tokens: [{ tone: 'property', width: 12 }, { tone: 'string', width: 22 }] },
  { indent: 0, tokens: [{ tone: 'punctuation', width: 8 }] },
];

const SHEETS = [
  { side: 'left', icon: FileCodeIcon, lines: TEST_LINES },
  { side: 'right', icon: FileCogIcon, lines: CONFIG_LINES },
];

// The prerendered page and a reader who asked for less motion see it settled.
// Otherwise the sheets wait behind the plate until the picture is first seen.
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
.playwright-picture {
  perspective: 420px;
}

/* The card's green, pooled behind the plate. */
.playwright-light {
  background: radial-gradient(closest-side, color-mix(in oklab, currentColor 22%, transparent), transparent);
}

.dark .playwright-light {
  background: radial-gradient(closest-side, color-mix(in oklab, currentColor 26%, transparent), transparent);
}

/* Each sheet hinges at the edge it tucks behind the plate, its far edge turned
   back and fading out. */
.playwright-sheet {
  background: linear-gradient(180deg, var(--card), var(--surface-2));
  box-shadow:
    0 0 0 1px var(--border),
    0 10px 22px -12px rgb(0 0 0 / 0.3);
}

.dark .playwright-sheet {
  background: linear-gradient(180deg, oklch(0.22 0 0), oklch(0.16 0 0));
  box-shadow:
    inset 0 1px 0 rgb(255 255 255 / 0.07),
    0 0 0 1px rgb(255 255 255 / 0.07),
    0 12px 26px -12px rgb(0 0 0 / 0.9);
}

.playwright-sheet-back {
  opacity: 0.55;
}

.playwright-sheet-left {
  right: calc(50% + 4px);
  transform-origin: 100% 50%;
  transform: translateX(var(--tuck, 0)) translateZ(var(--sink, 0)) rotateY(-20deg);
  mask-image: linear-gradient(to left, black 60%, transparent);
}

.playwright-sheet-right {
  left: calc(50% + 4px);
  transform-origin: 0% 50%;
  transform: translateX(calc(var(--tuck, 0) * -1)) translateZ(var(--sink, 0)) rotateY(20deg);
  mask-image: linear-gradient(to right, black 60%, transparent);
}

.playwright-sheet-back.playwright-sheet-left {
  --sink: -18px;

  right: calc(50% + 14px);
}

.playwright-sheet-back.playwright-sheet-right {
  --sink: -18px;

  left: calc(50% + 14px);
}

/* The plate: lit from above, its rim catching the light, and the card's green
   under it. */
.playwright-plate {
  background: linear-gradient(180deg, var(--card), color-mix(in oklab, var(--card) 93%, var(--foreground)));
  box-shadow:
    inset 0 1px 0 rgb(255 255 255 / 0.9),
    0 0 0 1px var(--border),
    0 12px 28px -10px color-mix(in oklab, currentColor 55%, transparent),
    0 2px 6px rgb(0 0 0 / 0.06);
}

.dark .playwright-plate {
  background: linear-gradient(180deg, oklch(0.26 0 0), oklch(0.16 0 0));
  box-shadow:
    inset 0 1px 0 rgb(255 255 255 / 0.16),
    inset 0 0 0 1px rgb(255 255 255 / 0.06),
    0 0 0 1px rgb(0 0 0 / 0.6),
    0 14px 32px -10px color-mix(in oklab, currentColor 60%, transparent);
}

.playwright-mark {
  filter: drop-shadow(0 2px 6px color-mix(in oklab, currentColor 35%, transparent));
}

@media (prefers-reduced-motion: no-preference) {
  .playwright-sheet,
  .playwright-plate,
  .playwright-light {
    transition:
      transform 0.9s cubic-bezier(0.22, 1, 0.36, 1),
      opacity 0.7s cubic-bezier(0.22, 1, 0.36, 1);
  }

  .playwright-sheet {
    transition-delay: 0.15s;
  }

  [data-waiting] .playwright-sheet {
    --tuck: 56px;

    opacity: 0;
  }

  [data-waiting] .playwright-plate {
    opacity: 0;
    transform: scale(0.92);
  }

  [data-waiting] .playwright-light {
    opacity: 0;
  }
}
</style>
