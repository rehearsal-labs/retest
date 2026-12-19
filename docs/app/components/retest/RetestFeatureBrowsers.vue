<template>
  <!-- The browsers card's picture: Chromium (Chrome's mark), Firefox and
       WebKit (Safari's mark), each on a glass disc, standing as one fan on a
       lit floor. The two outer discs are turned and set back behind the middle
       one. The light on the floor fades out before the picture's foot, so it melts into the card's
       own light. The discs fan out from the middle the first time the picture
       is seen; with less motion asked for it stands finished. -->
  <div
    ref="root"
    aria-hidden="true"
    class="browsers-picture relative flex h-20 w-full justify-center text-amber-500 dark:text-amber-400"
    :data-waiting="waiting ? '' : undefined"
  >
    <div class="browsers-light absolute bottom-0 left-1/2 h-28 w-80 -translate-x-1/2" />
    <div class="browsers-floor absolute top-18 left-1/2 h-px w-56 -translate-x-1/2" />

    <div class="browsers-stage relative h-20 w-56 shrink-0">
      <div
        v-for="browser in BROWSERS"
        :key="browser.mark"
        class="browsers-disc-wrap absolute top-1 left-1/2 flex flex-col items-center"
        :class="`browsers-${browser.place}`"
      >
        <span class="browsers-disc relative flex size-16 items-center justify-center rounded-full">
          <BrandMark brandColor class="size-9" :name="browser.mark" />
        </span>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import type { BrandIconKey } from '~/utils/brand-icons';

/** Chromium (Chrome's mark), Firefox and WebKit (Safari's mark), in the order the card's line names them. */
const BROWSERS: { mark: BrandIconKey; place: 'left' | 'middle' | 'right' }[] = [
  { mark: 'googlechrome', place: 'left' },
  { mark: 'firefoxbrowser', place: 'middle' },
  { mark: 'safari', place: 'right' },
];

// The prerendered page and a reader who asked for less motion see it settled.
// Otherwise the discs wait together in the middle until the picture is first
// seen.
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
.browsers-stage {
  perspective: 380px;
}

/* The card's amber, a low light pooled on the floor. It fades out before the
   picture's foot rather than stopping there, so no edge of it shows on the
   card. */
.browsers-light {
  background: radial-gradient(50% 55% at 50% 70%, color-mix(in oklab, currentColor 24%, transparent), transparent);
  mask-image: linear-gradient(to bottom, black 62%, transparent);
}

.dark .browsers-light {
  background: radial-gradient(50% 55% at 50% 70%, color-mix(in oklab, currentColor 26%, transparent), transparent);
}

.browsers-floor {
  background: linear-gradient(90deg, transparent, color-mix(in oklab, currentColor 50%, transparent), transparent);
}

/* The two outer discs are turned towards the middle and set back, so the
   three stand as one shallow fan. */
.browsers-disc-wrap {
  margin-left: -2rem;
  transform: translateX(var(--fan, 0)) translateZ(var(--depth, 0)) rotateY(var(--turn, 0deg));
}

.browsers-left {
  --fan: -58px;
  --depth: -44px;
  --turn: 28deg;
}

.browsers-right {
  --fan: 58px;
  --depth: -44px;
  --turn: -28deg;
}

.browsers-middle {
  z-index: 1;
}

/* A disc of glass: lit from above, a rim catching the light, and the card's
   amber under it. */
.browsers-disc {
  background:
    radial-gradient(120% 90% at 50% 0%, rgb(255 255 255 / 0.95), transparent 60%),
    linear-gradient(180deg, var(--card), color-mix(in oklab, var(--card) 90%, var(--foreground)));
  box-shadow:
    inset 0 1px 0 rgb(255 255 255 / 0.95),
    inset 0 -2px 6px rgb(0 0 0 / 0.05),
    0 0 0 1px var(--border),
    0 12px 24px -10px color-mix(in oklab, currentColor 50%, transparent),
    0 3px 8px rgb(0 0 0 / 0.08);
}

.dark .browsers-disc {
  background:
    radial-gradient(120% 90% at 50% 0%, rgb(255 255 255 / 0.1), transparent 60%),
    linear-gradient(180deg, oklch(0.26 0 0), oklch(0.15 0 0));
  box-shadow:
    inset 0 1px 0 rgb(255 255 255 / 0.18),
    inset 0 0 0 1px rgb(255 255 255 / 0.06),
    0 0 0 1px rgb(0 0 0 / 0.6),
    0 14px 28px -10px color-mix(in oklab, currentColor 55%, transparent);
}

/* The middle disc stands nearest, so it throws its shadow on the two behind it. */
.browsers-middle .browsers-disc {
  box-shadow:
    inset 0 1px 0 rgb(255 255 255 / 0.95),
    inset 0 -2px 6px rgb(0 0 0 / 0.05),
    0 0 0 1px var(--border),
    0 0 18px -2px rgb(0 0 0 / 0.12),
    0 14px 26px -10px color-mix(in oklab, currentColor 55%, transparent);
}

.dark .browsers-middle .browsers-disc {
  box-shadow:
    inset 0 1px 0 rgb(255 255 255 / 0.18),
    inset 0 0 0 1px rgb(255 255 255 / 0.06),
    0 0 0 1px rgb(0 0 0 / 0.6),
    0 0 22px rgb(0 0 0 / 0.55),
    0 16px 30px -10px color-mix(in oklab, currentColor 60%, transparent);
}

@media (prefers-reduced-motion: no-preference) {
  .browsers-disc-wrap {
    transition:
      transform 0.9s cubic-bezier(0.22, 1, 0.36, 1),
      opacity 0.6s cubic-bezier(0.22, 1, 0.36, 1);
  }

  .browsers-floor {
    transition:
      scale 0.9s cubic-bezier(0.22, 1, 0.36, 1),
      opacity 0.6s ease;
  }

  [data-waiting] .browsers-disc-wrap {
    --fan: 0;
    --depth: -60px;
    --turn: 0deg;

    opacity: 0;
  }

  [data-waiting] .browsers-middle {
    --depth: 0;

    opacity: 1;
  }

  [data-waiting] .browsers-floor {
    opacity: 0;
    scale: 0.3 1;
  }
}
</style>
