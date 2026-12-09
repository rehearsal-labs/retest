<template>
  <div>
    <!-- Retest's own page, before its docs (plans/retest/docs-rewrite-2026-10-15,
         promo-copy-v4.md, whose words and order these are). The opening's
         stage is the page's one signature: one test driving a phone, a
         browser and a Mac app. Everything after it is quiet: hairline frames,
         the theme's neutrals, and colour only where it means something. The
         sections stand well apart and arrive as they come into view. -->
    <RetestOpening />

    <section class="pt-24 md:pt-28 lg:pt-36">
      <div class="site-container">
        <Reveal>
          <SectionHeading
            heading="Put these apps in one test"
            supporting="Name each app in your config, then use it in your test."
          />
        </Reveal>

        <Reveal class="mt-12 md:mt-14">
          <RetestDrivers />
        </Reveal>
      </div>
    </section>

    <!-- Three ways to use AI with Retest, the AI check first and largest. On
         a wide screen it takes the left of the group and the other two stack
         beside it; a step narrower it takes a whole row and the two share the
         next; on a phone they stack in the order they are read. -->
    <section class="pt-24 md:pt-28 lg:pt-36">
      <div class="site-container">
        <Reveal>
          <SectionHeading
            heading="Use AI to check your app"
            supporting="Add AI checks to tests your coding agent can run."
          />
        </Reveal>

        <!-- The column beside the AI check is a fixed width, wide enough for
             the longest line of the browser-session example to show whole. -->
        <div class="mt-12 grid grid-cols-1 gap-4 md:mt-14 lg:grid-cols-2 xl:grid-cols-[minmax(0,1fr)_32rem]">
          <Reveal class="lg:col-span-2 xl:col-span-1 xl:row-span-2">
            <RetestAiCard
              link="Set up AI checks"
              title="Judge meaning and appearance"
              to="/docs/write#ai-checks"
            >
              <p>
                Ask a model whether text, screenshots or recorded frames meet a requirement. An undecided required
                check stays inconclusive.
              </p>
              <p>Use Anthropic, OpenAI or Azure OpenAI, or write your own judge adapter.</p>
              <template #visual>
                <RetestAiCheck />
              </template>
            </RetestAiCard>
          </Reveal>

          <Reveal :delay="0.06">
            <RetestAiCard
              link="Use your coding agent"
              title="Let your coding agent run the test"
              to="/docs/coding-agents"
            >
              <p>
                Your agent reads the failed check and what the page showed. The report ends with a command to inspect
                that run.
              </p>
              <!-- The agents Retest knows by the variables they set
                   (src/cli/agent-detection.ts). The marks take the line's own
                   muted colour and say what the sentence says, so a screen
                   reader hears the sentence alone. -->
              <p class="flex flex-col items-start gap-2 sm:flex-row sm:items-center sm:gap-3">
                <span aria-hidden="true" class="flex h-5 shrink-0 items-center gap-2">
                  <BrandMark class="size-4" name="claude" />
                  <BrandMark class="size-4" name="openai" />
                  <BrandMark class="size-4" name="cursor" />
                  <BrandMark class="size-4" name="googlegemini" />
                </span>
                Claude Code, Codex, Cursor and Gemini CLI.
              </p>
              <template #visual>
                <div
                  aria-hidden="true"
                  class="flex flex-1 items-center justify-center bg-surface-2 px-5 py-7 md:px-7 dark:bg-background"
                >
                  <RetestAgentInspectVisual />
                </div>
              </template>
            </RetestAiCard>
          </Reveal>

          <Reveal :delay="0.12">
            <RetestAiCard
              link="Build with browser sessions"
              title="Give your agent a browser"
              to="/docs/coding-agents#programmatic-agent-sessions"
            >
              <p>Build your own agent on Retest's browser sessions. It chooses the actions, and Retest runs them.</p>
              <p>Your code supplies the agent and sets how many sessions run at once.</p>
              <template #visual>
                <div class="flex flex-1 items-center justify-center bg-surface-2 px-5 py-7 dark:bg-background">
                  <RetestAiSessions />
                </div>
              </template>
            </RetestAiCard>
          </Reveal>
        </div>
      </div>
    </section>

    <!-- The test the stage played, to read at leisure, and the one-browser
         test beside it. Under the window, the same idea with two people: two
         named browser apps in one test. -->
    <section class="pt-24 md:pt-28 lg:pt-36">
      <div class="site-container">
        <Reveal>
          <SectionHeading
            heading="Read the test behind the flow"
            supporting="Each app has a name in the same TypeScript test."
          />
        </Reveal>

        <Reveal class="mt-12 md:mt-14">
          <RetestCodePanel />
        </Reveal>

        <Reveal class="mt-16 grid items-center gap-8 md:mt-20 lg:grid-cols-2 lg:gap-16">
          <div>
            <h3 class="text-xl font-medium leading-snug tracking-tight text-foreground">
              Check what the other user sees
            </h3>
            <p class="mt-3 text-pretty text-base leading-relaxed text-muted-foreground">
              Give an owner and a member their own browser apps. Check that a change by one appears for the other.
            </p>
            <p class="mt-3 text-pretty text-sm leading-relaxed text-muted-foreground">
              Each browser app has its own cookies and storage, and two apps can act at once.
            </p>
            <NuxtLink
              class="group mt-5 inline-flex items-center gap-1 rounded-sm text-sm font-medium text-foreground
                underline-offset-4 hover:underline"
              to="/docs/phones-and-desktop#one-test-across-platforms"
            >
              Use several apps
              <ArrowRightIcon
                aria-hidden="true"
                class="size-3.5 transition-transform duration-200 ease-out group-hover:translate-x-0.5
                  motion-reduce:transition-none"
              />
            </NuxtLink>
          </div>
          <!-- The picture says what the words beside it say, so a screen
               reader hears the words alone. -->
          <div
            aria-hidden="true"
            class="flex h-64 items-center justify-center rounded-xl border border-border bg-surface-2 px-4 shadow-xs
              sm:h-72 sm:px-6 dark:bg-background"
          >
            <RetestTwoPeopleVisual />
          </div>
        </Reveal>
      </div>
    </section>

    <!-- One measured fact: the words on one side, the number itself and the
         two longer runs drawn to scale on the other, a hairline between them.
         Where the number comes from closes the words' side, level with the
         last bar. On a phone the picture follows the words and the note
         closes the section. -->
    <section class="pt-24 md:pt-28 lg:pt-36">
      <div class="site-container">
        <div class="grid gap-y-10 lg:grid-cols-2 lg:grid-rows-[1fr_auto] lg:gap-y-8">
          <Reveal class="lg:pr-16">
            <SectionHeading
              :heading="`One test in ${RETEST_SPEED.oneTest}`"
              supporting="That is launch, the test and exit, on an app that answers at once."
            />
          </Reveal>

          <Reveal
            class="lg:col-start-2 lg:row-span-2 lg:row-start-1 lg:flex lg:items-end lg:border-l lg:border-border
              lg:pl-16"
            :delay="0.06"
          >
            <RetestSpeedBars />
          </Reveal>

          <Reveal class="lg:self-end lg:pr-16">
            <p class="text-pretty text-sm leading-relaxed text-muted-foreground">
              Median of five runs on an {{ RETEST_SPEED.machine }}, {{ RETEST_SPEED.measuredOn }}.
              <a
                class="rounded-sm whitespace-nowrap text-foreground underline decoration-border underline-offset-4
                  transition-colors hover:decoration-foreground"
                :href="RETEST_BENCHMARK_URL"
                rel="noopener"
                target="_blank"
              >Read the benchmark</a>
            </p>
          </Reveal>
        </div>
      </div>
    </section>

    <!-- One failed run, read three ways behind one switch. The window runs the
         container's full width, so Retest's long lines show whole on a wide
         screen. Under it, what Retest does when it cannot say pass or fail. -->
    <section class="pt-24 md:pt-28 lg:pt-36">
      <div class="site-container">
        <Reveal>
          <SectionHeading
            heading="Inspect the run you already have"
            supporting="Read the failed check and what the page showed. Inspect the saved run without opening the app
              again."
          />
        </Reveal>

        <Reveal class="mt-12 md:mt-14">
          <RetestFailure />

          <p class="mt-6 max-w-3xl text-pretty text-sm leading-relaxed text-muted-foreground">
            If the browser dies after a click was sent, Retest records the outcome as unknown.
          </p>
          <NuxtLink
            class="group mt-3 inline-flex items-center gap-1 rounded-sm text-sm font-medium text-foreground
              underline-offset-4 hover:underline"
            to="/docs/fix"
          >
            Read a failed run
            <ArrowRightIcon
              aria-hidden="true"
              class="size-3.5 transition-transform duration-200 ease-out group-hover:translate-x-0.5
                motion-reduce:transition-none"
            />
          </NuxtLink>
        </Reveal>
      </div>
    </section>

    <RetestRehearsal />

    <!-- The close: the heading, the line under it and the same two ways in as
         the opening, centred and flat. -->
    <section class="pt-24 pb-24 md:pt-28 md:pb-28 lg:pt-36 lg:pb-36">
      <div class="site-container">
        <Reveal class="text-center">
          <h2 class="display mx-auto max-w-3xl text-balance text-4xl leading-tight text-foreground md:text-5xl">
            Try it on your own app
          </h2>
          <p class="mx-auto mt-4 max-w-xl text-balance text-lg leading-relaxed text-muted-foreground">
            Write the actions, add a check and see what Retest reports.
          </p>

          <RetestActionRow class="mt-10" />
        </Reveal>
      </div>
    </section>
  </div>
</template>

<script setup lang="ts">
import { ArrowRightIcon } from '@lucide/vue';

definePageMeta({
  middleware: [() => prefetchGithubStars()],
});

const TITLE = 'Retest: one test across web, mobile and desktop';
const DESCRIPTION = 'Retest drives browsers, an iPhone simulator and a Mac app in the same test, and checks that a '
  + 'change made in one shows up in the others.';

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
