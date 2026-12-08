<template>
  <!-- Two browsers in one test, each its own app: the owner adds a task, it
       shows up in the member's window, and the check on it passes. Under them,
       the option that asks for both. It plays once, when it comes into view; a
       reader who asked for less motion sees the end. -->
  <div ref="root" class="flex w-full max-w-sm flex-col items-center gap-5">
    <div class="grid w-full grid-cols-2 gap-3">
      <div
        v-for="person in PEOPLE"
        :key="person"
        class="overflow-hidden rounded-lg border border-border bg-background shadow-xs dark:bg-surface-1"
      >
        <div class="flex h-7 items-center border-b border-border px-3 text-11 font-medium text-muted-foreground">
          {{ LABELS[person] }}
        </div>
        <div class="flex flex-col gap-2 p-3">
          <!-- Only the owner has the field and the button that add a task. -->
          <div v-if="person === 'owner'" class="flex items-center gap-1.5">
            <span
              class="flex h-5 min-w-0 flex-1 items-center rounded-sm border border-border px-1.5 text-10
                text-foreground"
            >
              <span class="truncate">Release checklist</span>
            </span>
            <motion.span
              :animate="{ scale: pressed ? 0.9 : 1 }"
              class="flex h-5 items-center rounded-sm bg-primary px-1.5 text-10 font-medium text-primary-foreground"
              :initial="false"
              :transition="press"
            >
              Add
            </motion.span>
          </div>
          <span class="h-1.5 w-4/5 rounded-full bg-muted" />
          <span class="h-1.5 w-3/5 rounded-full bg-muted" />
          <motion.div
            :animate="arrived(person) ? { opacity: 1, y: 0 } : { opacity: 0, y: -4 }"
            class="flex h-5 items-center justify-between gap-1 rounded-sm bg-muted/60 px-1.5 text-10 text-foreground"
            :initial="false"
            :transition="appear"
          >
            <span class="truncate">Release checklist</span>
            <motion.span
              v-if="person === 'member'"
              :animate="passed ? { opacity: 1, scale: 1 } : { opacity: 0, scale: 0.6 }"
              class="flex"
              :initial="false"
              :transition="appear"
            >
              <StatusMark :size="14" status="passed" />
            </motion.span>
          </motion.div>
        </div>
      </div>
    </div>

    <span
      class="inline-flex h-7 items-center rounded-full border border-border bg-background px-3 font-mono text-11
        text-foreground dark:bg-surface-1"
    >
      { apps: ['owner', 'member'] }
    </span>
  </div>
</template>

<script setup lang="ts">
import { motion } from 'motion-v';

const PEOPLE = ['owner', 'member'] as const;

/** Each window's name, as a person reads it; the option under them names the apps. */
const LABELS: Record<(typeof PEOPLE)[number], string> = { owner: 'Owner', member: 'Member' };

// The moments of the picture, in milliseconds from when it comes into view.
const DURATION = 3000;
const PRESSED_AT = 500;
const RELEASED_AT = 650;
const ADDED_AT = 800;
const SYNCED_AT = 1700;
const PASSED_AT = 2300;

const root = useTemplateRef<HTMLDivElement>('root');
const { time } = useDemoClock({ duration: DURATION, target: root });

const pressed = computed(() => time.value >= PRESSED_AT && time.value < RELEASED_AT);
const passed = computed(() => time.value >= PASSED_AT);

function arrived(person: (typeof PEOPLE)[number]): boolean {
  return time.value >= (person === 'owner' ? ADDED_AT : SYNCED_AT);
}

// Nothing eases for a reader who asked for less motion; the clock has already
// put the picture at its end for them.
const reducedMotion = usePreferredReducedMotion();
const appear = computed(() => ({ duration: reducedMotion.value === 'reduce' ? 0 : 0.25, ease: 'easeOut' as const }));
const press = computed(() => ({ duration: reducedMotion.value === 'reduce' ? 0 : 0.12, ease: 'easeOut' as const }));
</script>
