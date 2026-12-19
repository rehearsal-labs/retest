<template>
  <div>
    <!-- Retest's own page, before its docs: the opening says what Retest is,
         a grid of what it does follows, then the problem it solves, one test
         taken through Retest stage by stage, how coding agents use it,
         Rehearsal, which makes Retest, and the way in. Every claim is the
         2.0 beta's, as described in README.md and the guides. -->
    <RetestOpening />

    <RetestFeatureGrid />

    <RetestProblem />

    <RetestVerifyExample />

    <section id="agents" class="scroll-mt-20 pt-24 md:pt-28 lg:pt-36">
      <div class="site-container">
        <Reveal>
          <RetestChapter
            chapter="agents"
            heading="Built for the way agents write tests."
            :supporting="AGENTS_SUPPORTING"
          >
            <RetestAgentLoop />
          </RetestChapter>
        </Reveal>
      </div>
    </section>

    <RetestRehearsal />

    <!-- The close: the heading, the line under it and the command, with the
         way to the guides beside it, centred and flat. -->
    <section id="start" class="pt-24 pb-24 md:pt-28 md:pb-28 lg:pt-36 lg:pb-36">
      <div class="site-container">
        <Reveal class="text-center">
          <h2 class="display mx-auto max-w-3xl text-balance text-4xl leading-tight text-foreground md:text-5xl">
            Try it on your own tests
          </h2>
          <p class="mx-auto mt-4 max-w-xl text-balance text-lg leading-relaxed text-muted-foreground">
            Retest runs on your own machine, needs no account and sends no usage data.
          </p>

          <RetestWaysIn class="mt-10" label="Read the guides" to="/docs/getting-started" />
        </Reveal>
      </div>
    </section>
  </div>
</template>

<script setup lang="ts">
const AGENTS_SUPPORTING = 'Give your coding agent a way to check its own work. Retest identifies ineffective '
  + 'assertions and reports what the test missed, so the agent can improve it.';

const TITLE = 'Retest: the test verification engine for AI coding agents';
const DESCRIPTION = 'Retest simulates failures in the browser and shows which of your Playwright tests detect them. '
  + 'Retest is open source and runs locally.';

// The title is the copy's whole; the site-wide template would add
// " · Rehearsal" after it. The canonical link and the shared picture come
// from app.vue.
useHead({ titleTemplate: '%s' });

useSeoMeta({
  title: TITLE,
  description: DESCRIPTION,
  ogTitle: TITLE,
  ogDescription: DESCRIPTION,
  ogType: 'website',
});
</script>
