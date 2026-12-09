<template>
  <!-- The opening is one centred column: what the latest release adds, the
       heading, the line under it, the two ways in and one quiet line of facts.
       Under the column, the stage: one test driving an iPhone simulator app, a
       browser and a Mac app, with the test running in a band beneath them.

       The words rise into place one after another as the page first paints,
       and the stage arrives after them. Both are drawn by the stylesheet, so
       neither waits for the app, and a slow app changes nothing about how
       they arrive. -->
  <section class="retest-opening" :data-entrance="entrance">
    <div class="site-container pt-12 text-center md:pt-16">
      <div class="retest-entrance flex justify-center" :style="{ '--entrance-step': 0 }">
        <RetestAnnouncement />
      </div>

      <h1
        class="retest-entrance display mx-auto mt-8 max-w-5xl text-balance text-4xl leading-tight text-foreground
          sm:text-5xl md:mt-10"
        :style="{ '--entrance-step': 1 }"
      >
        One test across web, mobile and desktop.
      </h1>

      <p
        class="retest-entrance mx-auto mt-5 max-w-2xl text-pretty text-lg leading-relaxed
          text-muted-foreground"
        :style="{ '--entrance-step': 2 }"
      >
        Retest drives browsers, an iPhone simulator and a Mac app in the same test. Check that a change made in one
        shows up in the others.
      </p>

      <RetestActionRow class="retest-entrance mt-9" :style="{ '--entrance-step': 3 }" />

      <!-- The licence, and Retest's page on Entire with Entire's mark before
           it. What Retest needs to run is the quick start's to say. -->
      <p
        class="retest-entrance mt-5 flex flex-wrap items-center justify-center gap-x-2 gap-y-1.5 text-13
          text-muted-foreground"
        :style="{ '--entrance-step': 4 }"
      >
        <a
          class="rounded-sm underline-offset-4 transition-colors hover:text-foreground hover:underline"
          :href="RETEST_LICENCE_URL"
          rel="noopener"
          target="_blank"
        >Apache-2.0</a>
        <span aria-hidden="true">·</span>
        <a
          class="inline-flex items-center gap-1.5 rounded-sm underline-offset-4 transition-colors
            hover:text-foreground hover:underline"
          :href="RETEST_ENTIRE_URL"
          rel="noopener"
          target="_blank"
        >
          <EntireMark aria-hidden="true" class="size-3.5" />
          See Retest on Entire
          <ArrowUpRightIcon aria-hidden="true" class="size-3.5" />
        </a>
      </p>
    </div>

    <div class="site-container mt-14 md:mt-16">
      <RetestStage class="retest-stage-entrance" />
    </div>
  </section>
</template>

<script setup lang="ts">
import { ArrowUpRightIcon } from '@lucide/vue';

// The first page a visit loads plays the whole entrance, from the stylesheet
// and the first paint. A page reached by moving inside the site plays a short
// version, so coming back is not a wait. Which one is known before the first
// render, so the attribute never changes and no animation starts twice.
const nuxtApp = useNuxtApp();
const entrance = import.meta.server || nuxtApp.isHydrating ? 'load' : 'quick';
</script>

<style>
/* Unscoped, because the starting state hangs off a class on the document
   (`reveal-armed`) that a scoped rule cannot reach; the names are the
   opening's own. CSS animations rather than motion-v, so the starting state
   holds from the first paint, before the app runs, as the site's other
   openings do. Every rule sits behind the reduced-motion query: a reader who
   asked for less motion gets the words and the stage in place, as does a
   browser that runs no scripts, since the hidden start exists only under
   `reveal-armed`. */
@media (prefers-reduced-motion: no-preference) {
  .reveal-armed .retest-opening[data-entrance='load'] .retest-entrance {
    animation: retest-entrance-rise 560ms cubic-bezier(0.22, 1, 0.36, 1) both;
    animation-delay: calc(80ms + var(--entrance-step) * 85ms);
  }

  /* The stage arrives as the last line of words settles. */
  .reveal-armed .retest-opening[data-entrance='load'] .retest-stage-entrance {
    animation: retest-stage-arrive 800ms cubic-bezier(0.22, 1, 0.36, 1) 560ms both;
  }

  .retest-opening[data-entrance='quick'] .retest-entrance {
    animation: retest-entrance-rise 320ms cubic-bezier(0.22, 1, 0.36, 1) both;
    animation-delay: calc(var(--entrance-step) * 40ms);
  }

  .retest-opening[data-entrance='quick'] .retest-stage-entrance {
    animation: retest-stage-arrive 420ms cubic-bezier(0.22, 1, 0.36, 1) 160ms both;
  }
}

@keyframes retest-entrance-rise {
  from {
    opacity: 0;
    transform: translateY(10px);
  }

  to {
    opacity: 1;
    transform: none;
  }
}

@keyframes retest-stage-arrive {
  from {
    opacity: 0;
    transform: translateY(16px);
  }

  to {
    opacity: 1;
    transform: none;
  }
}
</style>
