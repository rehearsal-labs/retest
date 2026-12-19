<template>
  <!-- What Retest does, as five cards right under the opening: verification,
       wide, and the rules on the first row, each with a picture that plays,
       then Playwright, coding agents and the browsers on the second, each
       with a short picture built around its logos. Each card is one surface
       lit in its part's colour from behind its picture, with its words on
       the same light. Two columns on a middle screen and one on a phone. -->
  <section aria-labelledby="features-heading" class="site-container mt-14 md:mt-20">
    <h2 id="features-heading" class="sr-only">What Retest does</h2>

    <Reveal class="grid gap-4 md:grid-cols-2 lg:grid-cols-12">
      <RetestFeatureCard
        chapter="verify"
        class="md:col-span-2 lg:col-span-7"
        :icon="ShieldCheckIcon"
        line="Retest simulates failures to see whether your tests catch them."
        plain
        title="Test verification"
      >
        <RetestFeatureVerify />
      </RetestFeatureCard>

      <RetestFeatureCard
        chapter="rules"
        class="lg:col-span-5"
        :icon="ListChecksIcon"
        line="Retest identifies common mistakes that can make tests unreliable."
        plain
        title="Verification rules"
      >
        <RetestFeatureRules />
      </RetestFeatureCard>

      <!-- The opening's "Works with Playwright" link lands here, below the
           sticky bar. -->
      <RetestFeatureCard
        id="playwright"
        chapter="playwright"
        class="scroll-mt-24 lg:col-span-4"
        line="Works with your existing tests and configuration."
        plain
        title="Playwright"
      >
        <RetestFeaturePlaywright />
      </RetestFeatureCard>

      <RetestFeatureCard
        chapter="agents"
        class="lg:col-span-4"
        line="Give your agent the feedback it needs to improve tests."
        plain
        title="Coding agents"
      >
        <RetestFeatureAgents />
      </RetestFeatureCard>

      <RetestFeatureCard
        chapter="platforms"
        class="lg:col-span-4"
        line="Chromium, Firefox and WebKit."
        plain
        title="Browsers"
      >
        <RetestFeatureBrowsers />
      </RetestFeatureCard>
    </Reveal>
  </section>
</template>

<script setup lang="ts">
import {
  ListChecksIcon,
  ShieldCheckIcon,
} from '@lucide/vue';
</script>
