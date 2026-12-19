<template>
  <div>
    <!-- Retest's own page, before its docs: the opening says what Retest is,
         a grid of what it does follows, then the problem it solves, the
         fix, each part of the fix with its picture on alternating sides,
         Rehearsal, which makes Retest, and the way in. Every claim is the
         2.0 beta's, as described in README.md and the guides. -->
    <RetestOpening />

    <RetestFeatureGrid />

    <RetestProblem />

    <RetestFix />

    <section
      v-for="(chapter, index) in CHAPTER_ROWS"
      :id="chapter.chapter"
      :key="chapter.chapter"
      class="scroll-mt-20 pt-24 md:pt-28 lg:pt-36"
    >
      <div class="site-container">
        <Reveal>
          <RetestChapter
            :chapter="chapter.chapter"
            :heading="chapter.heading"
            :pictureFirst="index % 2 === 1"
            :supporting="chapter.supporting"
          >
            <component :is="chapter.picture" />
          </RetestChapter>
        </Reveal>
      </div>
    </section>

    <RetestRehearsal />

    <!-- The close, where the opening's Get started leads: the heading, the
         line under it and the ways in, centred and flat. -->
    <section id="start" class="pt-24 pb-24 md:pt-28 md:pb-28 lg:pt-36 lg:pb-36">
      <div class="site-container">
        <Reveal class="text-center">
          <h2 class="display mx-auto max-w-3xl text-balance text-4xl leading-tight text-foreground md:text-5xl">
            Try it on your own tests
          </h2>
          <p class="mx-auto mt-4 max-w-xl text-balance text-lg leading-relaxed text-muted-foreground">
            Retest runs on your own machine, needs no account and sends no usage data.
          </p>

          <RetestWaysIn class="mt-10" />
        </Reveal>
      </div>
    </section>
  </div>
</template>

<script setup lang="ts">
import type { Component } from 'vue';
import type { Chapter } from '~/utils/chapters';
import { RetestAgentLoop, RetestFakePasses, RetestPlatforms, RetestPlaywrightCompat, RetestVerifyRun } from '#components';

type ChapterRow = { chapter: Chapter; heading: string; supporting: string; picture: Component };

// Each part of Retest, its words beside its picture, swapping sides down the page.
const CHAPTER_ROWS: ChapterRow[] = [
  {
    chapter: 'verify',
    heading: 'Would the test notice a failed save?',
    supporting: 'For each test that passed and kept to the rules, Retest runs it again with up to two changes, one '
      + 'at a time: its last save answered with an error, and its last action skipped. The failed save never reaches '
      + 'the server. A test that still passes proves nothing about the change it missed.',
    picture: RetestVerifyRun,
  },
  {
    chapter: 'rules',
    heading: 'Four rules for every pass',
    supporting: 'Before it tries a single change, Retest checks every pass with fixed rules. A test proves nothing '
      + 'when it checks nothing, ignores a failed check or relies on a check that held only before the app answered. '
      + 'A test that answers its own save gets an incomplete verdict.',
    picture: RetestFakePasses,
  },
  {
    chapter: 'playwright',
    heading: 'Keep the same tests and runner',
    supporting: 'Retest uses the Playwright already installed in the project. Test files and config stay as they '
      + 'are. Pass file names, projects and filters to verify, just as you would to playwright test.',
    picture: RetestPlaywrightCompat,
  },
  {
    chapter: 'agents',
    heading: 'Made for the coding-agent loop',
    supporting: 'An agent runs one command, reads the findings and fixes the tests that need it. The package ships '
      + 'a skill that explains every verdict and how to fix a test without weakening it.',
    picture: RetestAgentLoop,
  },
  {
    chapter: 'platforms',
    heading: 'The same test in three browsers',
    supporting: "Retest works with Playwright's Chromium, Firefox and WebKit projects. Verify them together, or "
      + 'pick one with a project filter.',
    picture: RetestPlatforms,
  },
];

const TITLE = 'Retest: the test verification engine for AI coding agents';
const DESCRIPTION = 'Retest runs your Playwright tests again with a failed save or a skipped action, and shows which '
  + 'tests still pass. Open source, and no model decides a verdict.';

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
