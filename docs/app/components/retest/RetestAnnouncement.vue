<template>
  <!-- Where Retest stands: the beta, and that it is open source, leading to
       the repository. -->
  <a
    class="group inline-flex h-8 max-w-full items-center gap-2.5 rounded-full border border-border bg-surface-1 pr-3.5
      pl-1 text-13 transition-colors duration-200 hover:border-border-strong motion-reduce:transition-none"
    :href="RETEST_REPOSITORY_URL"
    rel="noopener"
    target="_blank"
  >
    <span class="rounded-full bg-foreground px-2.5 py-0.5 text-xs font-semibold text-background">Beta</span>
    <span
      class="min-w-0 truncate text-muted-foreground transition-colors duration-200 group-hover:text-foreground
        motion-reduce:transition-none"
    >Free and open source</span>
  </a>
</template>
