<template>
  <!-- What a reader can hand to Rehearsal once they have tried Retest
       themselves: Rehearsal's mark and the offer, how a test gets written, the
       flow on its way through Rehearsal across the whole row, then the three
       things it keeps doing, and a way to Rehearsal. Only what Rehearsal does
       for a web app today. -->
  <section class="pt-24 md:pt-28 lg:pt-36">
    <div class="site-container">
      <Reveal>
        <RehearsalLogo
          aria-label="Rehearsal"
          class="size-12"
          role="img"
        />
        <h2 class="display mt-6 max-w-3xl text-balance text-3xl leading-tight text-foreground md:text-4xl">
          Let Rehearsal write and run your tests
        </h2>
        <div class="mt-4 max-w-2xl space-y-3 text-pretty text-lg leading-relaxed text-muted-foreground">
          <p>Describe a flow in your web app. Rehearsal walks it in a browser and saves the steps.</p>
          <p>
            Rehearsal writes a Retest test from that flow and proves it passes. Then it checks the saved test again in
            a fresh browser.
          </p>
        </div>
      </Reveal>

      <Reveal class="mt-12 md:mt-14">
        <RetestRehearsalFlow />
      </Reveal>

      <Reveal class="mt-10">
        <dl class="grid gap-x-8 gap-y-6 border-t border-border pt-8 md:grid-cols-3">
          <div
            v-for="row in ROWS"
            :key="row.label"
          >
            <dt class="text-sm font-medium text-foreground">
              {{ row.label }}
            </dt>
            <dd class="mt-1.5 text-pretty text-sm leading-relaxed text-muted-foreground">
              {{ row.body }}
            </dd>
          </div>
        </dl>

        <div class="mt-10 flex flex-col gap-6 md:flex-row md:items-center md:justify-between">
          <p class="max-w-2xl text-pretty text-sm leading-relaxed text-muted-foreground">
            The tests are Retest tests, and you can read their source. Each run lists its steps and the recordings it
            saved.
          </p>
          <ActionLink
            arrow
            class="shrink-0 self-start md:self-center dark:bg-surface-1 dark:hover:bg-surface-2"
            to="https://rehearsal.dev"
            variant="outline"
          >
            See Rehearsal
          </ActionLink>
        </div>
      </Reveal>
    </div>
  </section>
</template>

<script setup lang="ts">
const ROWS: { label: string; body: string }[] = [
  {
    label: 'Update in chat',
    body: 'Ask in the chat to update a test when your app changes. The new version must pass again in a fresh browser.',
  },
  {
    label: 'Run on pull requests',
    body: 'Connect GitHub and choose which tests run on pull requests. Rehearsal posts a check that links to the run.',
  },
  {
    label: 'Use your coding agent',
    body: 'Your coding agent can start runs and read their evidence through Rehearsal\'s CLI or MCP.',
  },
];
</script>
