<template>
  <!-- TaskDesk, the fixture's Mac app (tests/fixtures/cross-platform/macos/TaskDesk/
       DeskView.swift), in its window: the sign-in form, then a field for a
       task's id, Show, the task shown with its state, and the account's tasks
       under it, listed only where the window is wide enough to keep their
       titles whole. The window's lights are quiet dots, so the only colour in
       it is the pass mark. -->
  <div
    class="flex size-full flex-col overflow-hidden rounded-xl border border-border-strong bg-background shadow-sm
      dark:bg-surface-1"
  >
    <div
      class="relative flex h-6 shrink-0 items-center border-b border-border bg-surface-2 px-3 lg:h-8 dark:bg-background"
    >
      <span class="flex gap-1.5">
        <span v-for="light in 3" :key="light" class="size-2 rounded-full bg-border-strong lg:size-3" />
      </span>
      <span class="absolute inset-x-0 text-center text-10 font-semibold text-muted-foreground lg:text-11">
        TaskDesk
      </span>
    </div>

    <div ref="screen" class="relative min-h-0 flex-1 p-2 text-10 lg:p-4 lg:text-11" :class="SCREEN">
      <div
        v-if="state.screen === 'sign-in'"
        class="grid max-w-56 grid-cols-[auto_minmax(0,1fr)] items-center gap-x-2 gap-y-1.5 lg:mt-2 lg:max-w-72
          lg:gap-y-2"
      >
        <span class="text-right">Account</span>
        <span :class="FIELD">
          <RetestStageText :caret="state.typing === 'account'" :value="state.account" />
        </span>
        <span class="text-right">Password</span>
        <span :class="FIELD">
          <RetestStageText :caret="state.typing === 'password'" :dots="state.password" />
        </span>
        <span />
        <span class="bg-primary text-primary-foreground" :class="BUTTON" data-stage-target="sign-in">Sign in</span>
      </div>

      <div v-else class="retest-stage-appear flex flex-col gap-1.5 lg:gap-3">
        <span class="flex items-center gap-1">
          Signed in as <span class="font-semibold">{{ STAGE_ACCOUNT }}</span>
          <span class="ml-auto" :class="[BUTTON, OUTLINED]">Sign out</span>
        </span>
        <span class="flex items-center gap-1.5">
          <span class="w-2/3 lg:w-1/2" :class="FIELD">
            <RetestStageText
              :caret="state.typing === 'task-id'"
              class="font-mono"
              placeholder="Task id"
              :value="state.taskId"
            />
          </span>
          <span :class="[BUTTON, OUTLINED]" data-stage-target="show">Show</span>
        </span>
        <span
          v-if="state.shown"
          class="retest-stage-appear grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5 rounded-md border
            border-border bg-surface-2 p-1.5 lg:gap-y-1 lg:p-2"
        >
          <span :class="LABEL">Id</span><span class="truncate font-mono">{{ STAGE_TASK_ID }}</span>
          <span :class="LABEL">Title</span><span class="truncate">{{ STAGE_TITLE }}</span>
          <span :class="LABEL">State</span>
          <span class="flex"><RetestStagePass :passed="state.passed">Done</RetestStagePass></span>
          <span :class="LABEL">Revision</span><span>2</span>
        </span>
        <span class="text-muted-foreground">4 tasks</span>
        <span class="grid grid-cols-[auto_minmax(0,1fr)_auto] gap-x-3 md:hidden lg:grid">
          <template v-for="task in TASKS" :key="task.id">
            <span class="font-mono" :class="ROW">{{ task.id }}</span>
            <span class="truncate" :class="ROW">{{ task.title }}</span>
            <span :class="ROW">{{ task.state }}</span>
          </template>
        </span>
      </div>

      <RetestStagePointer :container="screen" :pressed="state.pointer.pressed" :target="state.pointer.target" />
    </div>
  </div>
</template>

<script setup lang="ts">
import type { StageDesk } from '~/utils/retest-stage';
import { STAGE_ACCOUNT, STAGE_TASK_ID, STAGE_TITLE } from '~/utils/retest-stage';

defineProps<{ state: StageDesk }>();

/** The account's tasks as the desk lists them once the web's change has reached it. */
const TASKS = [
  { id: 'seed-ada-1', title: 'Release checklist', state: 'Open' },
  { id: 'seed-ada-2', title: 'Release checklist', state: 'Done' },
  { id: 'seed-ada-3', title: 'Write the changelog', state: 'Open' },
  { id: STAGE_TASK_ID, title: STAGE_TITLE, state: 'Done' },
];

/** What the window shows, which fades out and back as the scene starts again. */
const SCREEN = 'retest-stage-screen transition-opacity duration-300 motion-reduce:transition-none';
const FIELD = 'flex h-5 min-w-0 items-center rounded-sm border border-border-strong bg-background px-1.5 lg:h-6 '
  + 'lg:px-2 dark:bg-surface-2';
const BUTTON = 'flex h-5 shrink-0 items-center rounded-sm px-2 font-medium lg:h-6';
const OUTLINED = 'border border-border-strong bg-background text-foreground dark:bg-surface-2';
const LABEL = 'text-muted-foreground';
const ROW = 'flex h-5 min-w-0 items-center border-b border-border lg:h-6';

const screen = useTemplateRef<HTMLDivElement>('screen');
</script>
