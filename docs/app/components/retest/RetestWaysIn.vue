<template>
  <!-- The way in: one command that sets Retest up in the project and verifies
       the tests the reader chooses. It is the site's own install pill, with
       every package manager's version of the command, beside a button into
       the docs: the opening's goes to the quick start, the close's to the
       guides. The row stands
       a layer above the lines under it, so the pill's card opens over them. -->
  <div class="relative z-20 flex flex-col items-center gap-4">
    <div class="flex w-full max-w-sm flex-col items-stretch gap-3 sm:w-auto sm:max-w-none sm:flex-row sm:items-center">
      <RetestInstallCommand :commands="COMMANDS" @failed="failed = true" />
      <Button asChild class="group hover:bg-primary-hover" size="lg">
        <NuxtLink :to="to">
          {{ label }}
          <ArrowRightIcon
            aria-hidden="true"
            class="transition-transform duration-200 ease-out group-hover:translate-x-0.5
              motion-reduce:transition-none"
          />
        </NuxtLink>
      </Button>
    </div>

    <p v-if="failed" class="text-13 text-mark-fail-text" role="status">
      Could not copy. Select the text to copy it.
    </p>
  </div>
</template>

<script setup lang="ts">
import { ArrowRightIcon } from '@lucide/vue';

withDefaults(defineProps<{
  /** The button's words and where it leads. */
  label?: string;
  to?: string;
}>(), { label: 'Get started', to: '/docs/getting-started' });

// init finds the project's own Playwright and reads its lockfile for the
// package manager, so it needs nothing installed first.
const COMMANDS: [string, ...string[]] = [
  'npx retest init',
  'pnpm dlx retest init',
  'yarn dlx retest init',
  'bunx retest init',
];

const failed = ref(false);
</script>
