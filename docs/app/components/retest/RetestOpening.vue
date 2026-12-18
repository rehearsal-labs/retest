<template>
  <!-- The opening is one centred column: where Retest stands, the heading in
       two lines, the line under it, the quick start, where Retest lives, the
       Playwright it works with and the coding agents its skill serves. The grid of what Retest does follows it.

       The words rise into place one after another as the page first paints,
       drawn by the stylesheet, so they never wait for the app. -->
  <section class="retest-opening" :data-entrance="entrance">
    <div class="relative">
      <!-- The dot field runs under the words, faded at the edges and cleared
           under the heading, as on rehearsal.dev. -->
      <div aria-hidden="true" class="retest-hero-field pointer-events-none absolute inset-0">
        <ClientOnly>
          <RetestHeroField :gap="medium ? 20 : 16" :interactive="wide" />
        </ClientOnly>
      </div>

      <div class="site-container relative z-10 pt-12 text-center md:pt-16">
        <div class="retest-entrance flex justify-center" :style="{ '--entrance-step': 0 }">
          <RetestAnnouncement />
        </div>

        <h1
          class="retest-entrance display mx-auto mt-8 max-w-6xl text-balance text-4xl leading-[1.05] sm:text-5xl md:mt-10
            md:text-6xl xl:text-7xl"
          :style="{ '--entrance-step': 1 }"
        >
          <span class="block text-foreground">The test verification engine</span>
          <span class="block text-muted-foreground">for AI coding agents.</span>
        </h1>

        <p
          class="retest-entrance mx-auto mt-6 max-w-3xl text-pretty text-lg leading-relaxed text-muted-foreground
            md:text-xl"
          :style="{ '--entrance-step': 2 }"
        >
          Retest is an open-source tool that helps developers and AI coding agents verify the effectiveness of their
          tests.
        </p>

        <div class="retest-entrance mt-10 flex justify-center" :style="{ '--entrance-step': 3 }">
          <!-- Moves down the page to the commands in the close; the site's
               smooth scrolling holds for anyone who has not asked for less
               motion. -->
          <Button asChild class="group hover:bg-primary-hover" size="lg">
            <a href="#start">
              Get started
              <ArrowDownIcon
                aria-hidden="true"
                class="transition-transform duration-200 ease-out group-hover:translate-y-0.5
                  motion-reduce:transition-none"
              />
            </a>
          </Button>
        </div>

        <!-- Where Retest lives, GitHub and Entire side by side, and under them
             the Playwright it works with and the coding agents its skill
             serves, each in its own colour. The agents are named for screen
             readers and search. -->
        <div class="retest-entrance mt-10 flex flex-col items-center gap-5" :style="{ '--entrance-step': 4 }">
          <div class="flex items-center gap-6 text-sm text-muted-foreground">
            <a
              v-for="link in LINKS"
              :key="link.label"
              class="inline-flex items-center gap-1.5 rounded-sm underline-offset-4 transition-colors
                hover:text-foreground hover:underline"
              :href="link.to"
              rel="noopener"
              target="_blank"
            >
              <BrandMark v-if="link.label === 'GitHub'" aria-hidden="true" class="size-4" name="github" />
              <EntireMark v-else aria-hidden="true" class="size-4" />
              {{ link.label }}
              <ArrowUpRightIcon aria-hidden="true" class="size-3.5" />
            </a>
          </div>
          <!-- The Playwright it works with, and the coding agents its skill is
               for, each line after its marks. -->
          <div class="flex flex-col items-center gap-2.5 text-13 text-muted-foreground sm:flex-row sm:gap-6">
            <p class="flex items-center gap-2">
              <BrandMark aria-hidden="true" brandColor class="size-4" name="playwright" />
              Works with Playwright Test 1.66 and newer
            </p>
            <p class="flex items-center gap-3">
              <span class="flex items-center gap-2">
                <BrandMark
                  v-for="agent in AGENTS"
                  :key="agent"
                  aria-hidden="true"
                  brandColor
                  class="size-4"
                  :name="agent"
                />
              </span>
              Ships with a skill for coding agents
              <span class="sr-only">, such as Claude Code, Codex, Grok Build and Antigravity.</span>
            </p>
          </div>
        </div>
      </div>
    </div>
  </section>
</template>

<script setup lang="ts">
import type { BrandIconKey } from '~/utils/brand-icons';
import { ArrowDownIcon, ArrowUpRightIcon } from '@lucide/vue';

/** Claude Code, Codex, Grok Build (Cursor's cube) and Antigravity, in the order the line names them. */
const AGENTS: BrandIconKey[] = ['claude', 'openai', 'cursor', 'antigravity'];

const LINKS = [
  { label: 'GitHub', to: RETEST_REPOSITORY_URL },
  { label: 'Entire', to: RETEST_ENTIRE_URL },
];

// The first page a visit loads plays the whole entrance, from the stylesheet
// and the first paint. A page reached by moving inside the site plays a short
// version, so coming back is not a wait. Which one is known before the first
// render, so the attribute never changes and no animation starts twice.
const nuxtApp = useNuxtApp();
const entrance = import.meta.server || nuxtApp.isHydrating ? 'load' : 'quick';

// The pointer lifts the dots only on a wide screen; the dots are closer on a small one.
const wide = useMediaQuery('(min-width: 64rem)');
const medium = useMediaQuery('(min-width: 48rem)');
</script>

<style>
/* The field's mask: faded towards the bottom and the sides, and cleared in an
   oval under the words, so the heading and the commands stand on calm ground
   and the dots and their rings stay to the sides. */
.retest-hero-field {
  mask-image:
    linear-gradient(to bottom, black 60%, transparent 100%),
    linear-gradient(to right, transparent, black 12%, black 88%, transparent),
    radial-gradient(ellipse 32% 48% at 50% 48%, transparent 45%, black 100%);
  mask-composite: intersect;
}

/* Unscoped, because the starting state hangs off a class on the document
   (`reveal-armed`) that a scoped rule cannot reach; the names are the
   opening's own. CSS animations rather than motion-v, so the starting state
   holds from the first paint, before the app runs, as the site's other
   openings do. Every rule sits behind the reduced-motion query: a reader who
   asked for less motion gets the words in place, as does a browser that runs
   no scripts, since the hidden start exists only under `reveal-armed`. */
@media (prefers-reduced-motion: no-preference) {
  .reveal-armed .retest-opening[data-entrance='load'] .retest-entrance {
    animation: retest-entrance-rise 560ms cubic-bezier(0.22, 1, 0.36, 1) both;
    animation-delay: calc(80ms + var(--entrance-step) * 85ms);
  }

  .retest-opening[data-entrance='quick'] .retest-entrance {
    animation: retest-entrance-rise 320ms cubic-bezier(0.22, 1, 0.36, 1) both;
    animation-delay: calc(var(--entrance-step) * 40ms);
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
</style>
