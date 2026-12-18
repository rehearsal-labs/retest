<template>
  <!-- The ground every chapter's picture stands on, as on rehearsal.dev: a
       quiet surface lit softly from above in the chapter's colour, a shade
       deeper towards its corners, with a faint grid of dots. What stands on
       it goes in the slot. -->
  <div class="chapter-stage relative overflow-hidden rounded-2xl border border-border" :class="fit ? '' : 'aspect-4/3'">
    <div aria-hidden="true" class="chapter-light absolute inset-0" :class="CHAPTERS[chapter].ink" />
    <div aria-hidden="true" class="chapter-dots absolute inset-0" />
    <div :class="fit ? 'relative' : 'absolute inset-0'">
      <slot />
    </div>
  </div>
</template>

<script setup lang="ts">
import type { Chapter } from '~/utils/chapters';

import { CHAPTERS } from '~/utils/chapters';

// `fit` lets what stands on the stage set its height, as the opening's picture does.
defineProps<{ chapter: Chapter; fit?: boolean }>();
</script>

<style scoped>
.chapter-stage {
  background:
    radial-gradient(130% 100% at 50% 20%, transparent 55%, color-mix(in oklch, var(--foreground) 3%, transparent)),
    linear-gradient(to bottom, var(--surface-1), var(--surface-2));
}

/* At night the corners sink toward the page and a hairline of light runs
   along the top edge, so the stage reads as a surface and not a hole. */
.dark .chapter-stage {
  background:
    radial-gradient(130% 100% at 50% 20%, transparent 50%, color-mix(in oklch, var(--background) 55%, transparent)),
    var(--surface-1);
  box-shadow: inset 0 1px 0 color-mix(in oklch, var(--foreground) 7%, transparent);
}

.chapter-light {
  background: radial-gradient(90% 65% at 50% 0%, color-mix(in oklch, currentColor 11%, transparent), transparent);
}

.dark .chapter-light {
  background: radial-gradient(90% 65% at 50% 0%, color-mix(in oklch, currentColor 15%, transparent), transparent);
}

/* A grid of tiny dots in the text's colour, centred on the stage, clearest
   in the middle and gone before the frame's edge. */
.chapter-dots {
  --dot: color-mix(in oklch, var(--foreground) 16%, transparent);
  background-image: radial-gradient(circle, var(--dot) 0.75px, transparent 1.1px);
  background-position: center;
  background-size: 20px 20px;
  mask-image: radial-gradient(ellipse 62% 66% at 50% 42%, black 20%, transparent);
}
</style>
