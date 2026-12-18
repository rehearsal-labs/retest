<template>
  <!-- The way from the problem to Retest's parts: a line drops from the wall
       of tests, rose where the fakes were caught and green where it lands,
       on Retest's answer. The parts that follow are how that answer works. -->
  <section aria-labelledby="fix-heading" class="site-container flex flex-col items-center text-center">
    <div aria-hidden="true" class="h-20 w-px bg-linear-to-b from-mark-fail/70 to-mark-pass/70 md:h-28" />
    <Reveal class="flex flex-col items-center">
      <span
        class="inline-flex h-8 items-center gap-2 rounded-full border border-border bg-background pr-3.5 pl-2 text-sm
          font-medium text-foreground"
      >
        <RehearsalLogo class="size-4.5" />
        The fix
      </span>
      <h2 id="fix-heading" class="display mt-5 max-w-3xl text-balance text-3xl leading-tight text-foreground md:text-5xl">
        Retest tests your tests
      </h2>
      <p class="mt-5 max-w-2xl text-pretty text-lg leading-relaxed text-muted-foreground">
        Playwright still decides whether a test passes. Retest watches every run, applies fixed rules and gives each
        test a verdict. No AI model decides a verdict.
      </p>
    </Reveal>
  </section>
</template>
