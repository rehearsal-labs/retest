<template>
  <!-- The tasks web app in a Chrome window, as the fixture serves it
       (tests/fixtures/cross-platform/web): a blank tab until the test opens the app,
       then the sign-in form, the account's tasks with their ids, and the task
       page with its Done box and Save. Titles repeat on purpose, so the test
       opens the one task whose id the service assigned, and reads that id
       from the address. Below the widest layout the task page leaves out its
       title field, so what shows keeps its words whole. -->
  <div
    class="flex size-full flex-col overflow-hidden rounded-xl border border-border-strong bg-background shadow-sm
      dark:bg-surface-1"
  >
    <div class="flex h-7 shrink-0 items-end gap-3 bg-surface-2 pl-3 lg:h-9 lg:pl-4 dark:bg-background">
      <span class="flex gap-1.5 self-center">
        <span v-for="light in 3" :key="light" class="size-2 rounded-full bg-border-strong lg:size-3" />
      </span>
      <span
        class="flex h-6 w-28 min-w-0 items-center gap-1.5 rounded-t-lg bg-background px-2 text-10 text-foreground lg:h-7
          lg:w-44 lg:px-3 lg:text-11 dark:bg-surface-1"
      >
        <LoaderCircleIcon v-if="state.loading" class="retest-stage-spin size-3 shrink-0 text-muted-foreground" />
        <span v-else-if="state.view !== 'blank'" class="size-3 shrink-0 rounded-xs bg-muted-foreground/40" />
        <span class="min-w-0 flex-1 truncate">{{ state.view === 'blank' ? 'about:blank' : 'Tasks' }}</span>
        <XIcon class="size-3 shrink-0 text-muted-foreground" />
      </span>
    </div>

    <div class="flex h-7 shrink-0 items-center gap-1.5 border-b border-border px-2 lg:h-9 lg:gap-2 lg:px-3">
      <ArrowLeftIcon class="size-3 shrink-0 text-muted-foreground lg:size-3.5" />
      <ArrowRightIcon class="size-3 shrink-0 text-muted-foreground/50 lg:size-3.5" />
      <RotateCwIcon class="size-3 shrink-0 text-muted-foreground lg:size-3.5" />
      <span class="ml-1 flex h-5 min-w-0 flex-1 items-center rounded-full bg-surface-2 px-3 text-10 lg:h-6 lg:text-11">
        <span v-if="state.address === 'blank'" class="truncate text-muted-foreground" :class="SCREEN">about:blank</span>
        <RetestStagePass v-else :class="SCREEN" :passed="state.passed">
          <span class="text-foreground">{{ HOST }}</span><span
            v-if="state.address === 'task'"
            class="text-muted-foreground"
          >/tasks/{{ STAGE_TASK_ID }}</span>
        </RetestStagePass>
      </span>
    </div>

    <div
      ref="screen"
      class="relative min-h-0 flex-1 overflow-hidden"
      :class="[SCREEN, state.view === 'blank' ? '' : 'bg-surface-2 dark:bg-background']"
    >
      <template v-if="state.view !== 'blank'">
        <div
          class="flex h-6 items-center gap-2 border-b border-border bg-background px-2 lg:h-9 lg:px-4 dark:bg-surface-1"
        >
          <span class="text-11 font-semibold lg:text-13">Tasks</span>
          <span v-if="state.view !== 'sign-in'" class="ml-auto flex items-center gap-2 text-10 lg:text-11">
            <span class="text-muted-foreground">
              Signed in as <span class="font-semibold text-foreground">{{ STAGE_ACCOUNT }}</span>
            </span>
            <span class="hidden rounded-sm border border-border px-1.5 lg:inline">Sign out</span>
          </span>
        </div>

        <div
          v-if="state.view === 'sign-in'"
          class="mx-auto mt-2 flex w-3/5 flex-col gap-1 p-2 lg:mt-5 lg:w-1/2 lg:gap-1.5 lg:p-4"
          :class="PANEL"
        >
          <span class="text-11 font-semibold lg:text-13">Sign in</span>
          <span class="text-muted-foreground">Account</span>
          <span :class="FIELD">
            <RetestStageText :caret="state.typing === 'account'" :value="state.account" />
          </span>
          <span class="text-muted-foreground">Password</span>
          <span :class="FIELD">
            <RetestStageText :caret="state.typing === 'password'" :dots="state.password" />
          </span>
          <span class="mt-1" :class="[BUTTON, PRIMARY]" data-stage-target="sign-in">Sign in</span>
        </div>

        <div v-else-if="state.view === 'list'" class="retest-stage-appear m-2 p-2 lg:m-4 lg:p-4" :class="PANEL">
          <span class="block text-11 font-semibold lg:text-13">Your tasks</span>
          <span class="mt-0.5 block text-muted-foreground lg:mt-1">4 tasks Up to date</span>
          <div class="mt-1.5 grid grid-cols-[auto_minmax(0,1fr)_auto_auto] items-center gap-x-2 lg:mt-3 lg:gap-x-4">
            <span v-for="heading in ['Id', 'Title', 'State']" :key="heading" :class="HEADING">{{ heading }}</span>
            <span :class="HEADING" />
            <template v-for="task in TASKS" :key="task.id">
              <span class="font-mono" :class="CELL">{{ task.id }}</span>
              <span class="truncate" :class="CELL">{{ task.title }}</span>
              <span :class="CELL">{{ task.state }}</span>
              <span :class="CELL">
                <span
                  class="flex h-4 items-center rounded-sm border border-border px-1.5 lg:h-5 lg:px-2"
                  :data-stage-target="task.id === STAGE_TASK_ID ? 'open' : undefined"
                >Open</span>
              </span>
            </template>
          </div>
        </div>

        <div v-else class="retest-stage-appear m-2 flex flex-col gap-1 p-2 lg:m-4 lg:gap-1.5 lg:p-4" :class="PANEL">
          <span class="text-11 font-semibold lg:text-13">Task <span class="font-mono">{{ STAGE_TASK_ID }}</span></span>
          <span class="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5">
            <span class="text-muted-foreground">Title</span><span class="truncate">{{ STAGE_TITLE }}</span>
            <span class="text-muted-foreground">State</span><span>{{ state.saved ? 'Done' : 'Open' }}</span>
            <span class="text-muted-foreground">Revision</span><span>{{ state.saved ? 2 : 1 }}</span>
          </span>
          <span class="mt-1 hidden text-muted-foreground lg:block">Title</span>
          <span class="hidden lg:flex" :class="FIELD">{{ STAGE_TITLE }}</span>
          <span class="mt-1 flex items-center gap-1.5">
            <span
              class="flex size-3 items-center justify-center rounded-xs border lg:size-4"
              :class="state.done
                ? 'border-primary bg-primary text-primary-foreground'
                : 'border-border-strong bg-background'"
              data-stage-target="done"
            >
              <CheckIcon v-if="state.done" class="size-3" :strokeWidth="3.5" />
            </span>
            Done
          </span>
          <span class="mt-1 flex items-center gap-1.5">
            <span :class="[BUTTON, PRIMARY]" data-stage-target="save">Save</span>
            <span class="border border-border bg-background text-foreground dark:bg-surface-1" :class="BUTTON">
              Close
            </span>
          </span>
          <span v-if="state.saved" class="retest-stage-appear text-muted-foreground">Saved revision 2.</span>
        </div>
      </template>

      <RetestStagePointer :container="screen" :pressed="state.pointer.pressed" :target="state.pointer.target" />
    </div>
  </div>
</template>

<script setup lang="ts">
import type { StageWeb } from '~/utils/retest-stage';
import { ArrowLeftIcon, ArrowRightIcon, CheckIcon, LoaderCircleIcon, RotateCwIcon, XIcon } from '@lucide/vue';
import { STAGE_ACCOUNT, STAGE_TASK_ID, STAGE_TITLE } from '~/utils/retest-stage';

defineProps<{ state: StageWeb }>();

/** The address as Chrome shows it: no scheme, and the page's own path greyed after it. */
const HOST = '127.0.0.1:4310';

/** The account's tasks, oldest first: the three the fixture seeds and the one the phone made. */
const TASKS = [
  { id: 'seed-ada-1', title: 'Release checklist', state: 'Open' },
  { id: 'seed-ada-2', title: 'Release checklist', state: 'Done' },
  { id: 'seed-ada-3', title: 'Write the changelog', state: 'Open' },
  { id: STAGE_TASK_ID, title: STAGE_TITLE, state: 'Open' },
];

/** What the page shows, which fades out and back as the scene starts again. */
const SCREEN = 'retest-stage-screen transition-opacity duration-300 motion-reduce:transition-none';
/** One of the app's panels, on the grey page. */
const PANEL = 'rounded-lg border border-border bg-background text-10 lg:text-11 dark:bg-surface-1';
const FIELD = 'flex h-5 min-w-0 items-center rounded-sm border border-border px-1.5 lg:h-6 lg:px-2';
const BUTTON = 'flex h-5 items-center self-start rounded-sm px-2 font-medium lg:h-6 lg:px-3';
const PRIMARY = 'bg-primary text-primary-foreground';
const HEADING = 'border-b border-border pb-1 text-muted-foreground';
const CELL = 'flex h-5 min-w-0 items-center border-b border-border lg:h-7';

const screen = useTemplateRef<HTMLDivElement>('screen');
</script>
