<template>
  <!-- The ways in: the quick start's two steps as tabs, and under them the
       site's own install pill carrying that step's command for every package
       manager, then the quick start. The pill is made again
       for each tab, since its commands are fixed for its life. The row stands
       a layer above the lines under it, so the pill's card opens over them. -->
  <Tabs v-model="active" class="relative z-20 items-center gap-4">
    <TabsList>
      <TabsTrigger
        v-for="way in WAYS"
        :key="way.key"
        class="px-3.5 text-13"
        :value="way.key"
      >
        <span class="sm:hidden">{{ way.short }}</span>
        <span class="hidden sm:inline">{{ way.label }}</span>
      </TabsTrigger>
    </TabsList>

    <div class="flex w-full max-w-sm flex-col items-stretch gap-3 sm:w-auto sm:max-w-none sm:flex-row sm:items-center">
      <RetestInstallCommand :key="way.key" :commands="way.commands" @failed="failed = true" />
      <Button asChild class="group hover:bg-primary-hover" size="lg">
        <NuxtLink to="/docs/start">
          Get started
          <ArrowRightIcon
            aria-hidden="true"
            class="transition-transform duration-200 ease-out group-hover:translate-x-0.5
              motion-reduce:transition-none"
          />
        </NuxtLink>
      </Button>
    </div>

    <p class="text-13 text-muted-foreground">
      {{ way.note }}
    </p>
    <p v-if="failed" class="text-13 text-mark-fail-text" role="status">
      Could not copy. Select the text to copy it.
    </p>
  </Tabs>
</template>

<script setup lang="ts">
import { ArrowRightIcon } from '@lucide/vue';

// The two steps of the beta's quick start (README.md), each for every package
// manager, with a shorter tab name for a phone.
type Way = { key: 'install' | 'verify'; label: string; short: string; commands: [string, ...string[]]; note: string };

const WAYS: [Way, ...Way[]] = [
  {
    key: 'install',
    label: 'Install Retest',
    short: 'Install',
    commands: ['npm install -D retest@beta', 'pnpm add -D retest@beta', 'yarn add -D retest@beta', 'bun add -d retest@beta'],
    note: 'Needs Node 22 or newer and Playwright Test 1.66 or newer.',
  },
  {
    key: 'verify',
    label: 'Verify your tests',
    short: 'Verify',
    commands: ['npx retest verify', 'pnpm exec retest verify', 'yarn retest verify', 'bunx retest verify'],
    note: 'Runs your Playwright tests and gives each one a verdict.',
  },
];

const active = ref<Way['key']>('install');
const way = computed(() => WAYS.find(each => each.key === active.value) ?? WAYS[0]);
const failed = ref(false);
</script>
