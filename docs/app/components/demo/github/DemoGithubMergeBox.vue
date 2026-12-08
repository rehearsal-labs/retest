<template>
  <div class="overflow-hidden rounded-xl border border-border bg-card shadow-xs">
    <motion.div
      v-if="allPassed"
      :animate="{ opacity: 1, y: 0 }"
      class="flex items-center gap-2.5 border-b border-border px-4 py-3"
      :initial="entry"
      :transition="ENTER"
    >
      <DemoGithubMark :size="20" status="passed" />
      <p class="text-sm font-medium text-foreground">
        All checks have passed
      </p>
    </motion.div>

    <motion.div
      v-for="check in checks"
      :key="check.key"
      :animate="{ opacity: 1, y: 0 }"
      class="flex items-start gap-3 border-b border-border px-4 py-3 last:border-b-0"
      :initial="entry"
      :transition="ENTER"
    >
      <BrandMark
        v-if="check.key === 'vercel'"
        class="mt-0.5 size-4 shrink-0 text-foreground"
        name="vercel"
      />
      <RehearsalLogo v-else class="mt-0.5 size-4 shrink-0 rounded-sm" />

      <div class="min-w-0 flex-1">
        <p class="text-13 font-medium text-foreground">
          {{ check.name }}
        </p>
        <p class="mt-0.5 flex min-w-0 flex-wrap items-baseline gap-x-1.5 text-13 text-muted-foreground">
          <span>{{ check.summary }}</span>
          <!-- The sentence the check itself wrote, with its separator, so a
               line that has to break never ends on a dot. -->
          <span v-if="check.detail">
            <span aria-hidden="true" class="text-muted-foreground/60">&middot;</span>
            {{ check.detail }}
          </span>
        </p>
      </div>

      <span class="shrink-0 text-13 text-muted-foreground">Details</span>
    </motion.div>
  </div>
</template>

<script setup lang="ts">
import type { DemoGithubCheck } from '~/utils/demo-github';

import { motion, useReducedMotion } from 'motion-v';

// Where the result lands: the box GitHub draws on a pull request, with one line
// per service that reported on the commit. It is the site's own card in the
// site's own tokens, not a copy of GitHub's interface, and it says only what
// each check wrote.

defineProps<{ checks: DemoGithubCheck[]; allPassed: boolean }>();

const ENTER = { duration: 0.18, ease: 'easeOut' } as const;

const reduced = useReducedMotion();
const entry = computed(() => (reduced.value ? false : { opacity: 0, y: 4 }));
</script>
