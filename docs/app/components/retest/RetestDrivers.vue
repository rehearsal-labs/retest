<template>
  <!-- What Retest drives and how it speaks to each, as a table rather than a
       row of logos: one cell per platform with its owner's mark, its name and
       the protocol in the mono face. The browsers and Electron fill the first
       row and the native platforms the second, so the grid reads the way the
       line above it does. The eighth cell ties them together: any of them can
       be an app in the same test, and the whole cell leads to how. Eight cells
       fill four columns, two or one, so the shared hairlines stay whole at
       every width. On a phone each cell is a row, its marks beside the words. -->
  <ul
    class="grid grid-cols-1 gap-px overflow-hidden rounded-xl border border-border bg-border shadow-xs sm:grid-cols-2
      lg:grid-cols-4"
  >
    <li
      v-for="driver in DRIVERS"
      :key="driver.name"
      class="flex gap-4 bg-background p-5 sm:flex-col sm:gap-8 sm:p-6 dark:bg-surface-1"
    >
      <span aria-hidden="true" class="flex h-6 w-14 shrink-0 items-center gap-2 sm:w-auto">
        <BrandMark
          v-for="mark in driver.marks"
          :key="mark"
          brandColor
          class="size-6 shrink-0"
          :name="mark"
        />
      </span>
      <span class="flex min-w-0 flex-col">
        <span class="text-base font-medium text-foreground">{{ driver.name }}</span>
        <span v-if="driver.protocol" class="mt-1 font-mono text-13 text-muted-foreground">{{ driver.protocol }}</span>
        <SoonLabel v-else class="mt-1 text-13" />
      </span>
    </li>
    <li class="flex">
      <!-- The link is drawn inside the cell, so its focus ring is not cut off
           by the table's rounded edge. -->
      <NuxtLink
        class="flex w-full gap-4 bg-background p-5 transition-colors duration-200 hover:bg-surface-1
          focus-visible:-outline-offset-2 sm:flex-col sm:gap-8 sm:p-6 motion-reduce:transition-none dark:bg-surface-1
          dark:hover:bg-surface-2"
        to="/docs/phones-and-desktop#one-test-across-platforms"
        @blur="pointed = false"
        @focus="pointed = true"
        @pointerenter="pointed = true"
        @pointerleave="pointed = false"
      >
        <span aria-hidden="true" class="flex h-6 w-14 shrink-0 items-center sm:w-auto">
          <LayersIcon class="size-6 text-muted-foreground" />
        </span>
        <span class="flex min-w-0 flex-col">
          <span class="text-base font-medium text-foreground">Any of them in one test</span>
          <!-- A narrow cell breaks after the key, never inside the list. -->
          <span class="mt-1 font-mono text-13 text-muted-foreground">
            apps: <span class="whitespace-nowrap">['phone', 'web', 'desk']</span>
          </span>
          <span class="mt-3 inline-flex items-center gap-1 text-xs font-medium text-foreground">
            See how
            <motion.span
              :animate="{ x: pointed && !still ? 3 : 0 }"
              aria-hidden="true"
              class="inline-flex"
              :initial="false"
              :transition="NUDGE"
            >
              <ArrowRightIcon class="size-3.5" />
            </motion.span>
          </span>
        </span>
      </NuxtLink>
    </li>
  </ul>
</template>

<script setup lang="ts">
import type { BrandIconKey } from '~/utils/brand-icons';
import { ArrowRightIcon, LayersIcon } from '@lucide/vue';
import { motion } from 'motion-v';

type Driver = { name: string; marks: BrandIconKey[]; protocol?: string };

// What each platform is driven through, from Retest's drivers
// (src/runner/target-drivers.ts): the browsers and Electron run on the
// Playwright driver. Edge and Chromium share Chrome's cell; WebKit carries the
// mark of Safari, the browser built on it, and Apple's mark stands for both of
// its platforms. Android is built but not yet checked, so it shows Soon where
// the protocol would be.
const DRIVERS: Driver[] = [
  { name: 'Chrome, Chromium and Edge', marks: ['googlechrome', 'microsoftedge'], protocol: 'Playwright' },
  { name: 'Firefox', marks: ['firefoxbrowser'], protocol: 'Playwright' },
  { name: 'WebKit', marks: ['safari'], protocol: 'Playwright' },
  { name: 'Electron', marks: ['electron'], protocol: 'Playwright' },
  { name: 'iOS simulator', marks: ['apple'], protocol: 'XCTest, through WebDriverAgent' },
  { name: 'macOS apps', marks: ['apple'], protocol: 'XCTest, through a macOS runner' },
  { name: 'Android', marks: ['android'] },
];

// The arrow leans the way the link goes while the cell is pointed at or
// focused, and stays put for a reader who asked for less motion.
const pointed = ref(false);
const reducedMotion = usePreferredReducedMotion();
const still = computed(() => reducedMotion.value === 'reduce');
const NUDGE = { duration: 0.2, ease: 'easeOut' } as const;
</script>
