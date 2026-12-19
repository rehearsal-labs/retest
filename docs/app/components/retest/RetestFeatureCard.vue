<template>
  <!-- One card of the grid under the opening, drawn as a single lit surface:
       its name and one line, after a small icon in the part's colour when it
       has one, and under them a picture of its own. Nothing divides the words from the picture. The
       part's colour rises as one soft light from behind the picture and is
       all but gone by the words, and the card's rim catches that light along
       its lower edge. Under the pointer the light brightens. The card takes
       two rows of the grid, so the pictures of one row start level even when
       one card's line takes two lines. Each picture hides its own decoration
       from screen readers. -->
  <article
    class="feature-card relative isolate row-span-2 grid grid-rows-subgrid gap-0 overflow-hidden rounded-3xl"
    :class="CHAPTERS[chapter].ink"
  >
    <div
      class="grid content-start gap-x-2.5 px-5 pt-5 pb-1.5 text-foreground"
      :class="icon ? 'grid-cols-[auto_1fr]' : 'grid-cols-1'"
    >
      <component :is="icon" v-if="icon" aria-hidden="true" class="mt-1 size-4" :class="CHAPTERS[chapter].ink" />
      <h3 class="text-base leading-6 font-medium text-foreground">{{ title }}</h3>
      <p class="mt-0.5 text-sm leading-5.5 text-pretty text-muted-foreground" :class="icon ? 'col-start-2' : ''">{{ line }}</p>
    </div>

    <!-- The light belongs to the picture's row and reaches up behind the
         words, so it starts where the picture stands whatever the words'
         height. -->
    <div class="relative flex min-h-21">
      <div aria-hidden="true" class="feature-light pointer-events-none absolute inset-x-0 -top-24 bottom-0 -z-10" />
      <div v-if="!plain" aria-hidden="true" class="feature-dots absolute inset-0 -z-10" />
      <div class="flex min-w-0 flex-1 items-center justify-center px-5 py-3 text-foreground">
        <slot />
      </div>
    </div>
  </article>
</template>

<script setup lang="ts">
import type { Component } from 'vue';
import type { Chapter } from '~/utils/chapters';

import { CHAPTERS } from '~/utils/chapters';

defineProps<{
  chapter: Chapter;
  /** A small icon before the title; a card whose picture already shows its logos goes without. */
  icon?: Component;
  title: string;
  line: string;
  /** No dots behind the picture. */
  plain?: boolean;
}>();
</script>

<style scoped>
/* The card carries the part's colour as its text colour only so its own
   layers can light themselves with it; the words and the picture are set
   back to the page's colour in the template.

   By day the card is white, a breath of grey at the top, and its colour
   spills faintly onto the page under it. */
.feature-card {
  background: linear-gradient(to bottom, var(--surface-1), var(--card) 45%);
  box-shadow:
    0 1px 2px rgb(0 0 0 / 0.04),
    0 14px 28px -24px color-mix(in oklab, currentColor 45%, transparent);
}

/* At night the card sits a step above the page and deepens towards its foot,
   where the picture's light is strongest. */
.dark .feature-card {
  background: linear-gradient(to bottom, oklch(0.17 0 0), oklch(0.135 0 0));
  box-shadow: 0 18px 36px -30px color-mix(in oklab, currentColor 45%, transparent);
}

/* The rim: a quiet hairline all round, brightest along the top where the
   light from above would catch it, and taking the part's colour along the
   bottom, under the picture. Drawn as a ring so it follows the corners. */
.feature-card::after {
  position: absolute;
  inset: 0;
  padding: 1px;
  pointer-events: none;
  content: '';
  border-radius: inherit;
  background:
    radial-gradient(60% 55% at 50% 100%, color-mix(in oklab, currentColor 55%, transparent), transparent),
    linear-gradient(to bottom, oklch(0.88 0 0), var(--border) 40%);
  mask:
    linear-gradient(#000 0 0) content-box exclude,
    linear-gradient(#000 0 0);
  opacity: 0.85;
}

.dark .feature-card::after {
  background:
    radial-gradient(60% 55% at 50% 100%, color-mix(in oklab, currentColor 60%, transparent), transparent),
    linear-gradient(
      to bottom,
      color-mix(in oklch, var(--foreground) 16%, transparent),
      color-mix(in oklch, var(--foreground) 7%, transparent) 45%
    );
}

/* The part's colour, pooled behind the picture and rising softly to the
   words, where it is all but gone. */
.feature-light {
  background:
    radial-gradient(70% 62% at 50% 68%, color-mix(in oklab, currentColor 13%, transparent), transparent),
    linear-gradient(to top, color-mix(in oklab, currentColor 5%, transparent), transparent 75%);
  opacity: 0.8;
  transform-origin: 50% 100%;
}

.dark .feature-light {
  background:
    radial-gradient(70% 62% at 50% 68%, color-mix(in oklab, currentColor 19%, transparent), transparent),
    linear-gradient(to top, color-mix(in oklab, currentColor 7%, transparent), transparent 75%);
}

/* Under the pointer the light brightens and the rim warms. */
.feature-card:hover .feature-light,
.feature-card:hover::after {
  opacity: 1;
}

/* With motion allowed the light also rises a little further towards the
   words, from where the picture stands. */
@media (prefers-reduced-motion: no-preference) {
  .feature-light {
    transition:
      opacity 0.5s cubic-bezier(0.25, 1, 0.5, 1),
      scale 0.6s cubic-bezier(0.25, 1, 0.5, 1);
  }

  .feature-card::after {
    transition: opacity 0.5s cubic-bezier(0.25, 1, 0.5, 1);
  }

  .feature-card:hover .feature-light {
    scale: 1.08;
  }
}

/* A faint dot grid, clearest in the middle. */
.feature-dots {
  --dot: color-mix(in oklch, var(--foreground) 16%, transparent);
  background-image: radial-gradient(circle, var(--dot) 0.75px, transparent 1.1px);
  background-position: center;
  background-size: 16px 16px;
  mask-image: radial-gradient(ellipse 70% 90% at 50% 50%, black 20%, transparent);
}
</style>
