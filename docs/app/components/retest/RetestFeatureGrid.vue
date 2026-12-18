<template>
  <!-- What Retest does, as a grid of cards right under the opening: one large
       card on the left as tall as two, and two small ones in each of the
       other columns. Two columns on a middle screen and one on a phone. Each
       picture stands on its part's colour. The finding and the browsers move
       gently, only while the grid is on screen. -->
  <section
    ref="section"
    aria-labelledby="features-heading"
    class="site-container mt-14 md:mt-20"
    data-feature-grid
    :data-playing="playing ? '' : undefined"
  >
    <h2 id="features-heading" class="sr-only">What Retest does</h2>

    <Reveal class="grid gap-4 md:grid-cols-2 xl:grid-cols-[1.85fr_1fr_1fr]">
      <RetestFeatureCard
        chapter="verify"
        class="md:col-span-2 xl:col-span-1 xl:col-start-1 xl:row-span-2 xl:row-start-1"
        :icon="ShieldCheckIcon"
        line="See which tests miss a failed save or a skipped action"
        title="Verify"
      >
        <RetestFeatureVerify />
      </RetestFeatureCard>

      <RetestFeatureCard
        chapter="playwright"
        class="xl:col-start-2 xl:row-start-1"
        :icon="FileCodeIcon"
        line="Playwright runs the tests you already have"
        title="Playwright"
      >
        <!-- Playwright's mark beside the tests it runs, unchanged. -->
        <div aria-hidden="true" class="flex flex-1 items-center justify-center gap-4 p-4">
          <span
            class="flex size-14 shrink-0 items-center justify-center rounded-2xl border border-border bg-card shadow-md
              shadow-foreground/10"
          >
            <BrandMark brandColor class="size-8" name="playwright" />
          </span>
          <span
            class="inline-flex items-center gap-1.5 rounded-full border border-border bg-card px-2.5 py-1 font-mono text-11
              text-muted-foreground shadow-xs"
          >
            <FileCodeIcon class="size-3" />
            tests/*.spec.ts
          </span>
        </div>
      </RetestFeatureCard>

      <RetestFeatureCard
        chapter="rules"
        class="xl:col-start-2 xl:row-start-2"
        :icon="ListChecksIcon"
        line="Flags a pass with no Playwright check"
        title="Rules"
      >
        <!-- A test's last line, a click with no check after it, and Retest's
             finding popping in over its end. -->
        <div aria-hidden="true" class="flex flex-1 items-center justify-center p-4">
          <div class="relative pt-6">
            <code
              class="block rounded-lg border border-border bg-card px-3 py-2 font-mono text-13 whitespace-nowrap
                text-foreground shadow-sm"
            ><span class="text-muted-foreground">await</span> save.click()</code>
            <span
              class="feature-stop absolute -top-1 -right-6 inline-flex items-center gap-1 rounded-full bg-mark-fail py-0.5 pr-2
                pl-1 text-10 font-medium whitespace-nowrap text-mark-fail-ink shadow-sm"
            >
              <CircleAlertIcon class="size-3" />
              No Playwright check
            </span>
          </div>
        </div>
      </RetestFeatureCard>

      <RetestFeatureCard
        chapter="platforms"
        class="xl:col-start-3 xl:row-start-1"
        :icon="GlobeIcon"
        line="Verify web tests in Chromium, Firefox and WebKit"
        title="Browsers"
      >
        <!-- The three browsers in an endless line, many times over so the
             line never runs out on a wide card. -->
        <div aria-hidden="true" class="feature-marquee flex flex-1 items-center overflow-hidden py-4">
          <div class="feature-marquee-track flex w-max gap-3 pr-3">
            <span
              v-for="(mark, index) in PLATFORM_LINE"
              :key="index"
              class="flex size-11 shrink-0 items-center justify-center rounded-xl border border-border bg-card shadow-md
                shadow-foreground/10"
            >
              <BrandMark brandColor class="size-5.5" :name="mark" />
            </span>
          </div>
        </div>
      </RetestFeatureCard>

      <RetestFeatureCard
        chapter="agents"
        class="xl:col-start-3 xl:row-start-2"
        :icon="BotIcon"
        line="A skill that tells agents what each verdict means"
        title="Coding agents"
      >
        <div aria-hidden="true" class="flex flex-1 flex-col items-center justify-center gap-3 p-4">
          <div class="flex gap-2">
            <span
              v-for="agent in AGENTS"
              :key="agent"
              class="flex size-9 items-center justify-center rounded-full border border-border bg-card shadow-sm"
            >
              <BrandMark brandColor class="size-4.5" :name="agent" />
            </span>
          </div>
          <span
            class="inline-flex items-center gap-2 rounded-lg border border-border bg-card px-3 py-1.5 font-mono text-13
              text-foreground shadow-sm"
          >
            <span class="text-sky-600 dark:text-sky-400">$</span>
            npx retest verify
          </span>
        </div>
      </RetestFeatureCard>
    </Reveal>
  </section>
</template>

<script setup lang="ts">
import type { BrandIconKey } from '~/utils/brand-icons';
import { BotIcon, CircleAlertIcon, FileCodeIcon, GlobeIcon, ListChecksIcon, ShieldCheckIcon } from '@lucide/vue';

/** Chromium (Chrome's mark), Firefox and WebKit (Safari's mark), the browsers the beta verifies tests in. */
const PLATFORMS: BrandIconKey[] = ['googlechrome', 'firefoxbrowser', 'safari'];
const PLATFORM_LINE = Array.from({ length: 8 }, () => PLATFORMS).flat();

/** Claude Code, Codex, Grok Build (Cursor's cube) and Antigravity, as the opening shows them. */
const AGENTS: BrandIconKey[] = ['claude', 'openai', 'cursor', 'antigravity'];

const section = useTemplateRef<HTMLElement>('section');
const playing = useElementVisibility(section);
</script>

<style scoped>
/* The finding pops in over the click's end, waits and fades, while the grid
   is on screen and never for a reader who asked for less motion, who sees it
   showing. */
/* The platforms' line fades at both ends and moves by one set of marks per
   loop, so the loop never shows a seam. With less motion asked for it stands
   still. */
.feature-marquee {
  mask-image: linear-gradient(to right, transparent, black 2.5rem, black calc(100% - 2.5rem), transparent);
}

@media (prefers-reduced-motion: no-preference) {
  [data-playing] .feature-marquee-track {
    animation: feature-marquee 8s linear infinite;
  }

  [data-playing] .feature-stop {
    transform-origin: left bottom;
    animation: feature-stop 4.8s ease-out infinite;
  }
}

@keyframes feature-marquee {
  to {
    transform: translateX(-12.5%);
  }
}

@keyframes feature-stop {
  0%,
  42% {
    opacity: 0;
    transform: scale(0.6);
  }

  50%,
  88% {
    opacity: 1;
    transform: none;
  }

  100% {
    opacity: 0;
    transform: none;
  }
}
</style>
