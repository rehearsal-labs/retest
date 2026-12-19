<template>
  <!-- Who makes Retest, in one band drawn as one more card of the grid under
       the opening: a single lit surface with a thin rim, brightest along its
       top. Where each card is lit from below in its part's colour, this band
       is lit from below in all of Rehearsal's own colours at once, side by
       side, and its lower rim catches them. The light is all but gone before
       it reaches the words, which stand on the plain surface. Rehearsal's
       mark, who made Retest and how the two belong together, and the way to
       Rehearsal, in one row; on a phone they stand one under another. -->
  <section aria-labelledby="rehearsal-heading" class="pt-16 md:pt-20 lg:pt-24">
    <div class="site-container">
      <Reveal>
        <div class="rehearsal-band relative isolate overflow-hidden rounded-3xl">
          <div aria-hidden="true" class="rehearsal-light pointer-events-none absolute inset-x-0 bottom-0 h-24 -z-10" />

          <div class="flex flex-col gap-5 px-6 pt-7 pb-9 sm:flex-row sm:items-center sm:gap-7 md:px-10 md:pt-8 md:pb-10">
            <RehearsalLogo aria-hidden="true" class="rehearsal-mark size-14 shrink-0 self-start rounded-2xl sm:self-center md:size-16" />
            <div class="min-w-0 flex-1">
              <h2 id="rehearsal-heading" class="display text-balance text-2xl leading-tight text-foreground lg:text-3xl">
                Made by the Rehearsal <span class="whitespace-nowrap">team <HeartIcon
                  aria-hidden="true"
                  class="ml-0.5 inline size-[0.8em] -translate-y-px fill-current text-rose-500"
                /></span>
              </h2>
              <p class="rehearsal-line mt-2 text-pretty text-base leading-relaxed lg:text-lg">
                Retest is the open-source test verification engine behind Rehearsal.
              </p>
            </div>
            <!-- The site's primary button, as the opening's "Get started" is:
                 white with dark words at night. Rehearsal is another site, so
                 it opens in a new tab. -->
            <ActionLink
              class="self-start hover:bg-primary-hover sm:self-center"
              rel="noopener"
              target="_blank"
              to="https://rehearsal.dev"
            >
              rehearsal.dev
              <ArrowUpRightIcon aria-hidden="true" />
            </ActionLink>
          </div>
        </div>
      </Reveal>
    </div>
  </section>
</template>

<script setup lang="ts">
import { ArrowUpRightIcon, HeartIcon } from '@lucide/vue';
</script>

<style scoped>
/* Rehearsal's own colours (emerald, sky, violet and rose) in that order,
   so each meets the one beside it in a hue of its own: teal, indigo and
   magenta. By day they are a step deeper, so the light shows on white. */
.rehearsal-band {
  --emerald: oklch(69.6% 0.17 162.48);
  --sky: oklch(68.5% 0.169 237.323);
  --violet: oklch(60.6% 0.25 292.717);
  --rose: oklch(64.5% 0.246 16.439);
  --spectrum: linear-gradient(to right, var(--emerald), var(--sky) 36%, var(--violet) 66%, var(--rose));

  /* The card's day surface: white, a breath of grey at the top, and the
     colours spilling faintly onto the page under it. */
  background: linear-gradient(to bottom, var(--surface-1), var(--card) 45%);
  box-shadow:
    0 1px 2px rgb(0 0 0 / 0.04),
    0 18px 32px -26px color-mix(in oklab, var(--violet) 50%, transparent);
}

/* The card's night surface, a step above the page and deepening towards the
   foot, where the light is. */
.dark .rehearsal-band {
  --emerald: oklch(76.5% 0.177 163.223);
  --sky: oklch(74.6% 0.16 232.661);
  --violet: oklch(70.2% 0.183 293.541);
  --rose: oklch(71.2% 0.194 13.428);

  background: linear-gradient(to bottom, oklch(0.17 0 0), oklch(0.135 0 0));
  box-shadow: 0 20px 40px -30px color-mix(in oklab, var(--violet) 55%, transparent);
}

/* Two rings drawn the way the cards draw theirs, so they follow the corners:
   a quiet hairline all round, brightest along the top, and over it the
   colours along the lower edge, fading out up the sides. */
.rehearsal-band::before,
.rehearsal-band::after {
  position: absolute;
  inset: 0;
  padding: 1px;
  pointer-events: none;
  content: '';
  border-radius: inherit;
}

.rehearsal-band::before {
  background: linear-gradient(to bottom, oklch(0.88 0 0), var(--border) 40%);
  mask:
    linear-gradient(#000 0 0) content-box exclude,
    linear-gradient(#000 0 0);
}

.dark .rehearsal-band::before {
  background: linear-gradient(
    to bottom,
    color-mix(in oklch, var(--foreground) 16%, transparent),
    color-mix(in oklch, var(--foreground) 7%, transparent) 45%
  );
}

.rehearsal-band::after {
  background: var(--spectrum);
  mask:
    linear-gradient(to top, #000, transparent 55%) intersect,
    linear-gradient(#000 0 0) content-box exclude,
    linear-gradient(#000 0 0);
}

/* The colours rising from the foot of the band, strongest at the edge and
   fading out well below the words, and softening at both ends so the
   corners stay calm. */
.rehearsal-light {
  background: var(--spectrum);
  mask-image:
    linear-gradient(to top, #000, rgb(0 0 0 / 0.3) 28%, transparent 70%),
    linear-gradient(to right, transparent, #000 10%, #000 90%, transparent);
  mask-composite: intersect;
  opacity: 0.38;
  transform-origin: 50% 100%;
}

.dark .rehearsal-light {
  opacity: 0.55;
}

/* The line under the heading, a softer step of the heading's colour that
   still reads at a glance on either surface. */
.rehearsal-line {
  color: color-mix(in oklch, var(--foreground) 74%, var(--card));
}

/* The mark stands off the surface on a plain shadow of its own, black at
   night too, so it never reads as a glow around the mark. */
.rehearsal-mark {
  box-shadow:
    0 3px 8px rgb(0 0 0 / 0.1),
    0 14px 28px -12px rgb(0 0 0 / 0.4);
}

.dark .rehearsal-mark {
  box-shadow:
    0 0 0 1px rgb(0 0 0 / 0.6),
    0 14px 28px -10px rgb(0 0 0 / 0.9);
}

/* Under the pointer the light brightens, as it does on the cards. */
.rehearsal-band:hover .rehearsal-light {
  opacity: 0.5;
}

.dark .rehearsal-band:hover .rehearsal-light {
  opacity: 0.7;
}

/* With motion allowed the light also rises a little, from the foot. */
@media (prefers-reduced-motion: no-preference) {
  .rehearsal-light {
    transition:
      opacity 0.5s cubic-bezier(0.25, 1, 0.5, 1),
      scale 0.6s cubic-bezier(0.25, 1, 0.5, 1);
  }

  .rehearsal-band:hover .rehearsal-light {
    scale: 1 1.15;
  }
}
</style>
