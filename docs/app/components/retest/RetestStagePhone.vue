<template>
  <!-- TaskPhone on an iPhone simulator, as the fixture app draws itself
       (tests/fixtures/cross-platform/ios/TaskPhone/PhoneView.swift): one form of
       grouped rows under the app's name. Signed out it asks for the account
       and the password; signed in it takes a new task's title and shows the
       task it created. Below the widest layout the signed-in rows are left
       out, so every row that shows keeps its words whole. A tap lands as a
       ring on the control's centre. -->
  <div
    class="flex size-full flex-col rounded-3xl border border-border-strong bg-background p-1 shadow-sm
      dark:bg-surface-1"
  >
    <div class="relative flex min-h-0 flex-1 flex-col overflow-hidden rounded-2xl bg-surface-2 dark:bg-background">
      <div class="relative flex h-6 shrink-0 items-center justify-between px-3 text-10 font-semibold lg:h-8 lg:px-4">
        <span>9:41</span>
        <span
          class="absolute top-1.5 left-1/2 h-3 w-1/4 -translate-x-1/2 rounded-full bg-foreground lg:top-2 lg:h-4
            dark:bg-surface-2"
        />
        <span class="flex items-center gap-0.5 lg:gap-1">
          <SignalIcon class="hidden size-3 lg:block" :strokeWidth="2.5" />
          <WifiIcon class="size-3" :strokeWidth="2.5" />
          <BatteryFullIcon class="size-3" :strokeWidth="2" />
        </span>
      </div>

      <p class="shrink-0 px-3 pt-1 text-13 font-bold text-foreground lg:text-lg lg:tracking-tight">
        TaskPhone
      </p>

      <div
        v-if="state.screen === 'sign-in'"
        class="flex flex-col gap-1.5 px-1.5 pt-2 lg:px-2"
        :class="SCREEN"
      >
        <p :class="SECTION">
          Sign in
        </p>
        <div :class="GROUP">
          <div :class="ROW">
            <RetestStageText :caret="state.typing === 'account'" placeholder="Account" :value="state.account" />
          </div>
          <div :class="[ROW, DIVIDED]">
            <RetestStageText :caret="state.typing === 'password'" :dots="state.password" placeholder="Password" />
          </div>
          <div class="relative font-medium" :class="[ROW, DIVIDED]">
            Sign in
            <span v-if="state.tap === 'sign-in'" :class="TOUCH" />
          </div>
        </div>
      </div>

      <div v-else class="flex flex-col gap-1.5 px-1.5 pt-2 lg:px-2" :class="SCREEN">
        <div class="hidden flex-col gap-1.5 lg:flex">
          <p :class="SECTION">
            Signed in
          </p>
          <div :class="GROUP">
            <div class="justify-between" :class="ROW">
              <span class="text-muted-foreground">Account</span>
              <span>{{ STAGE_ACCOUNT }}</span>
            </div>
            <div class="text-muted-foreground" :class="[ROW, DIVIDED]">
              Sign out
            </div>
          </div>
        </div>

        <p class="lg:mt-1" :class="SECTION">
          New task
        </p>
        <div :class="GROUP">
          <div :class="ROW">
            <RetestStageText :caret="state.typing === 'title'" placeholder="Title" :value="state.title" />
          </div>
          <div class="relative font-medium" :class="[ROW, DIVIDED]">
            Create task
            <span v-if="state.tap === 'create'" :class="TOUCH" />
          </div>
        </div>

        <template v-if="state.created">
          <p class="retest-stage-appear lg:mt-1" :class="SECTION">
            Created
          </p>
          <div class="retest-stage-appear" :class="GROUP">
            <div class="justify-between" :class="ROW">
              <span class="text-muted-foreground">Id</span>
              <span class="min-w-0 truncate font-mono">{{ STAGE_TASK_ID }}</span>
            </div>
            <div class="justify-between" :class="[ROW, DIVIDED]">
              <span class="text-muted-foreground">Title</span>
              <span class="min-w-0 truncate">{{ STAGE_TITLE }}</span>
            </div>
            <div class="justify-between" :class="[ROW, DIVIDED]">
              <span class="text-muted-foreground">State</span>
              <RetestStagePass :passed="state.passed">
                Open
              </RetestStagePass>
            </div>
          </div>
        </template>
      </div>

      <span class="absolute bottom-1 left-1/2 h-1 w-1/3 -translate-x-1/2 rounded-full bg-foreground/80 lg:bottom-1.5" />
    </div>
  </div>
</template>

<script setup lang="ts">
import type { StagePhone } from '~/utils/retest-stage';
import { BatteryFullIcon, SignalIcon, WifiIcon } from '@lucide/vue';
import { STAGE_ACCOUNT, STAGE_TASK_ID, STAGE_TITLE } from '~/utils/retest-stage';

defineProps<{ state: StagePhone }>();

/** What the screen shows, which fades out and back as the scene starts again. */
const SCREEN = 'retest-stage-screen transition-opacity duration-300 motion-reduce:transition-none';
/** A group's heading, in the quiet colour above its rows. */
const SECTION = 'px-1.5 text-10 text-muted-foreground lg:px-2';
/** A group of rows on its own rounded face, lifted off the screen behind it. */
const GROUP = 'overflow-hidden rounded-lg bg-background dark:bg-surface-2';
/** A row of the form: one line at the phone's own small size, a larger one on the widest layout. */
const ROW = 'flex h-6 min-w-0 items-center gap-2 px-2 text-10 text-foreground lg:h-7 lg:px-3 lg:text-11';
/** The hairline between two rows of a group. */
const DIVIDED = 'border-t border-border';
/** A finger on the control's centre: a ring that opens out and fades. */
const TOUCH = 'retest-stage-touch pointer-events-none absolute top-1/2 left-1/2 size-7 rounded-full border '
  + 'border-foreground/30 bg-foreground/10';
</script>
