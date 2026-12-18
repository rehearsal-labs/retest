<template>
  <!-- One card of the grid under the opening: a small icon in the part's
       colour, its name and one line, and a picture of its own on a ground lit
       softly in that colour, with the site's dots. The picture sits under the
       words, or on top of them as a band when `band` is set. -->
  <article class="feature-card flex flex-col overflow-hidden rounded-2xl border border-border bg-card">
    <div class="grid grid-cols-[auto_1fr] gap-x-3 p-5 sm:px-6">
      <component :is="icon" aria-hidden="true" class="mt-0.75 size-4.5" :class="CHAPTERS[chapter].ink" />
      <h3 class="text-base leading-6 font-medium text-foreground">{{ title }}</h3>
      <p v-if="line" class="col-start-2 mt-1 text-sm leading-relaxed text-pretty text-muted-foreground">{{ line }}</p>
    </div>

    <div
      class="relative isolate flex min-h-24 flex-1 flex-col overflow-hidden border-border"
      :class="band ? 'order-first min-h-44 border-b' : 'border-t'"
    >
      <div
        aria-hidden="true"
        class="absolute inset-0 -z-10"
        :class="[CHAPTERS[chapter].ink, band ? 'feature-band' : 'feature-light']"
      />
      <div aria-hidden="true" class="feature-dots absolute inset-0 -z-10" />
      <slot />
    </div>
  </article>
</template>

<script setup lang="ts">
import type { Component } from 'vue';
import type { Chapter } from '~/utils/chapters';

import { CHAPTERS } from '~/utils/chapters';

defineProps<{
  chapter: Chapter;
  icon: Component;
  title: string;
  line?: string;
  /** The picture as a band across the top of a tall card. */
  band?: boolean;
}>();
</script>

<style scoped>
/* At night a hairline of light runs along the top edge, as on the chapter
   stages, so the card reads as a surface and not a hole. */
.dark .feature-card {
  box-shadow: inset 0 1px 0 color-mix(in oklch, var(--foreground) 6%, transparent);
}

/* The part's colour washed in from the top corner and fading across. */
.feature-light {
  background:
    radial-gradient(120% 100% at 100% 0%, color-mix(in oklab, currentColor 20%, transparent), transparent 70%),
    linear-gradient(160deg, color-mix(in oklab, currentColor 8%, var(--surface-1)), var(--surface-1) 70%);
}

.dark .feature-light {
  background:
    radial-gradient(120% 100% at 100% 0%, color-mix(in oklab, currentColor 24%, transparent), transparent 70%),
    linear-gradient(160deg, color-mix(in oklab, currentColor 10%, var(--surface-1)), var(--surface-1) 75%);
}

/* The band: the colour rising from a low glowing curve, like light over a
   horizon, deeper than a plain card's wash. */
.feature-band {
  background:
    radial-gradient(150% 75% at 50% 125%, color-mix(in oklab, currentColor 50%, transparent) 30%,
      color-mix(in oklab, currentColor 14%, transparent) 62%, transparent 80%),
    linear-gradient(to bottom, var(--surface-1), color-mix(in oklab, currentColor 12%, var(--surface-1)));
}

.dark .feature-band {
  background:
    radial-gradient(150% 75% at 50% 125%, color-mix(in oklab, currentColor 55%, transparent) 30%,
      color-mix(in oklab, currentColor 18%, transparent) 62%, transparent 80%),
    linear-gradient(to bottom, var(--surface-1), color-mix(in oklab, currentColor 14%, var(--surface-1)));
}

/* The site's dots (RetestChapterStage.vue), clearest in the middle. */
.feature-dots {
  --dot: color-mix(in oklch, var(--foreground) 16%, transparent);
  background-image: radial-gradient(circle, var(--dot) 0.75px, transparent 1.1px);
  background-position: center;
  background-size: 16px 16px;
  mask-image: radial-gradient(ellipse 75% 85% at 50% 45%, black 25%, transparent);
}
</style>
