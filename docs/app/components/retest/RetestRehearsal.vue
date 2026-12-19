<template>
  <!-- A quiet word from the company that makes Retest: Rehearsal's mark, who
       makes Retest, what Rehearsal does in one line (README.md's last
       paragraph, shortened), that Retest is open source, and the ways to star
       Retest and to ask for Rehearsal. On a phone the parts stand one under
       another. -->
  <section class="pt-24 md:pt-28 lg:pt-36">
    <div class="site-container">
      <Reveal>
        <div
          class="flex flex-col gap-5 rounded-2xl border border-border bg-surface-1 p-6 sm:flex-row sm:items-center sm:gap-6
            md:p-8"
        >
          <RehearsalLogo aria-hidden="true" class="size-10 shrink-0" />
          <div class="min-w-0 flex-1">
            <h2 class="text-lg font-semibold text-foreground">
              Retest is made by Rehearsal.
            </h2>
            <p class="mt-1 max-w-3xl text-pretty text-base leading-relaxed text-muted-foreground">
              Rehearsal's agents explore your app, check each pull request and write tests from the flows you save.
            </p>
            <p class="mt-3 max-w-3xl text-pretty text-base leading-relaxed text-foreground">
              Retest is free and open source, and we're building Rehearsal on top of it. Support the team by giving
              Retest a star on GitHub.
            </p>
          </div>
          <div class="flex shrink-0 flex-wrap gap-3 self-start sm:self-center">
            <ActionLink :to="RETEST_REPOSITORY_URL">
              <StarIcon aria-hidden="true" />
              Star on GitHub
            </ActionLink>
            <ActionLink arrow to="https://rehearsal.dev" variant="outline">
              Request early access
            </ActionLink>
          </div>
        </div>
      </Reveal>
    </div>
  </section>
</template>

<script setup lang="ts">
import { StarIcon } from '@lucide/vue';
</script>
