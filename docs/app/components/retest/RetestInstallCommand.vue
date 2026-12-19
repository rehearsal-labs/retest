<template>
  <!-- The line that installs a package, as a pill beside the button that
       leads to its docs: Retest's by default, or whichever commands the caller
       gives, such as the CLI's global install. The chosen package manager's
       command is in the mono face, its manager in bold, with a round copy
       button at its end. Pointing at it, or reaching it with the keyboard,
       opens a card around it without moving it, listing every manager's
       command with the chosen one where the pill was. The row under the
       pointer, or the arrow keys, carries the highlight and the copy button;
       choosing a row copies its command and makes that manager the pill's.
       The choice is the docs' own package-manager choice, so the two agree.
       The pill is as wide as the longest command, so changing manager moves
       nothing, and every hairline is a ring that takes no room, so the card's
       first row lands exactly on the pill. Focus from the keyboard draws the
       site's focus outline round the pill, and round the card while it is
       open over it, so a closed picker still shows where focus is. A copy the
       browser refused selects the command instead, and the caller says so
       under its row (RetestWaysIn). -->
  <div
    ref="root"
    :class="cn('relative text-13 sm:text-sm', props.class)"
    @pointerenter="onPointerEnter"
    @pointerleave="onPointerLeave"
  >
    <div
      :id="`${id}-control`"
      ref="control"
      :aria-activedescendant="open ? optionId(highlightedManager) : undefined"
      :aria-controls="`${id}-list`"
      :aria-expanded="open"
      aria-haspopup="listbox"
      :aria-label="`Copy ${command(chosen)}`"
      class="flex h-10 w-full cursor-pointer items-center gap-2 rounded-full bg-surface-2 pr-1 pl-4 font-mono
        text-foreground ring-1 ring-border ring-inset focus-visible:outline-2 focus-visible:outline-offset-2
        focus-visible:outline-primary sm:pl-5"
      role="combobox"
      tabindex="0"
      @blur="onBlur"
      @click="show"
      @focus="onFocus"
      @keydown="onKeydown"
    >
      <span class="grid min-w-0 flex-1 text-left">
        <!-- Every command, hidden, holds the pill at the longest one's width.
             Below 1024px the pill takes the room it has instead, unless it is
             fitted, and a command longer than that ends in an ellipsis. -->
        <span
          v-for="manager in MANAGERS"
          :key="manager.label"
          aria-hidden="true"
          class="invisible col-start-1 row-start-1 whitespace-nowrap"
          :class="props.fitted ? 'min-w-0' : 'max-lg:hidden'"
        ><span class="font-semibold">{{ manager.label }}</span>{{ manager.rest }}</span>
        <code
          ref="current"
          class="col-start-1 row-start-1 truncate whitespace-nowrap"
        ><span class="font-semibold">{{ chosen.label }}</span>{{ chosen.rest }}</code>
      </span>
      <span
        aria-hidden="true"
        class="flex size-8 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground"
      >
        <CheckIcon v-if="copied === chosen.label" class="size-4" />
        <CopyIcon v-else class="size-4" />
      </span>
    </div>

    <AnimatePresence>
      <motion.div
        v-if="open"
        :id="`${id}-list`"
        :animate="{ opacity: 1 }"
        aria-label="Package managers"
        class="absolute -inset-x-1 -top-1 z-30 rounded-3xl bg-background p-1 font-mono text-foreground
          shadow-lg ring-1 ring-border dark:bg-surface-1 dark:ring-border-strong"
        :class="keyboardFocus ? 'outline-2 outline-offset-2 outline-primary' : ''"
        :exit="{ opacity: 0 }"
        :initial="{ opacity: 0 }"
        role="listbox"
        :transition="cardTransition"
        @mousedown.prevent
      >
        <!-- The highlight is the pill itself, moving to the row it is on with
             its copy button. -->
        <motion.div
          :animate="{ y: highlighted * ROW_PITCH }"
          aria-hidden="true"
          class="absolute inset-x-1 top-1 flex h-10 items-center justify-end rounded-full bg-surface-2 pr-1 ring-1
            ring-border ring-inset"
          :initial="false"
          :transition="glideTransition"
        >
          <span class="flex size-8 items-center justify-center rounded-full bg-primary text-primary-foreground">
            <CheckIcon v-if="copied === highlightedManager.label" class="size-4" />
            <CopyIcon v-else class="size-4" />
          </span>
        </motion.div>

        <div class="relative flex flex-col gap-1" role="none">
          <motion.div
            v-for="(manager, index) in order"
            :id="optionId(manager)"
            :key="manager.label"
            :ref="(element) => keepRow(manager, element)"
            :animate="{ opacity: 1, y: 0 }"
            :aria-selected="index === highlighted"
            class="flex h-10 min-w-0 cursor-pointer items-center whitespace-nowrap pr-11 pl-4 sm:pl-5"
            :initial="index === 0 ? false : { opacity: 0, y: -8 }"
            role="option"
            :transition="rowTransition(index)"
            @click="copy(manager)"
            @pointerenter="highlighted = index"
          >
            <code class="truncate"><span class="font-semibold">{{ manager.label }}</span>{{ manager.rest }}</code>
          </motion.div>
        </div>
      </motion.div>
    </AnimatePresence>

    <span aria-live="polite" class="sr-only">{{ copied ? 'Copied' : '' }}</span>
  </div>
</template>

<script setup lang="ts">
import type { ComponentPublicInstance, HTMLAttributes } from 'vue';
import { CheckIcon, CopyIcon } from '@lucide/vue';
import { cn } from '~/lib/utils';
import { AnimatePresence, motion } from 'motion-v';

const props = withDefaults(defineProps<{
  /** The name Retest is installed under. The home page gives its short name on npm. */
  packageName?: string;
  /**
   * Every package manager's whole command, in the order the docs' tabs give
   * them, each starting with the manager's tab label. Without them the pill
   * installs Retest under `packageName`.
   */
  commands?: [string, ...string[]];
  /**
   * Holds the longest command's width at every screen width, narrower only
   * where the column is, as the docs pages' pills do.
   */
  fitted?: boolean;
  class?: HTMLAttributes['class'];
}>(), {
  packageName: 'retest',
  commands: undefined,
  fitted: false,
  class: undefined,
});
const emit = defineEmits<{ failed: [] }>();

type Manager = { label: string; rest: string };

/**
 * The quick start's install commands for the package Retest publishes, in the
 * order the docs' package-manager tabs give them.
 */
function retestCommands(packageName: string): [string, ...string[]] {
  return [
    `npm i -D ${packageName}`,
    `pnpm add -D ${packageName}`,
    `yarn add -D ${packageName}`,
    `bun add -d ${packageName}`,
  ];
}

// The install and verify commands use different executables for the same manager.
function managerName(label: string): string {
  if (label === 'npx') return 'npm';
  if (label === 'bunx') return 'bun';
  return label;
}

function managerOf(command: string): Manager {
  const space = command.indexOf(' ');
  return { label: command.slice(0, space), rest: command.slice(space) };
}

// The commands are fixed for the life of the pill, so the list is built once.
const { packageName, commands } = props;
const [FIRST_COMMAND, ...OTHER_COMMANDS] = commands ?? retestCommands(packageName);
const FIRST_MANAGER = managerOf(FIRST_COMMAND);
const MANAGERS: Manager[] = [FIRST_MANAGER, ...OTHER_COMMANDS.map(managerOf)];

/** The docs' sync key for package managers (DocsTabs keeps the choice under it). */
const SYNC = 'package-manager';

/** A row's height and the gap under it, which the highlight moves by. */
const ROW_PITCH = 44;

/** How long the copy button shows it copied before it goes back. */
const COPIED_MS = 1600;

/** How long the card waits after the pointer leaves, so crossing a gap does not close it. */
const CLOSE_GRACE_MS = 150;

/**
 * How long the pointer rests on the pill before the card opens, so a pointer
 * passing over it while the page scrolls opens nothing.
 */
const OPEN_REST_MS = 280;

const id = useId();

function command(manager: Manager): string {
  return `${manager.label}${manager.rest}`;
}

function optionId(manager: Manager): string {
  return `${id}-${manager.label}`;
}

// The reader's package manager is the docs' own choice: the same shared state
// the docs' tabs read while the reader moves between pages, and the same
// stored value for the next visit. Storage is read after the page mounts, so
// hydration draws the first manager, as the prerendered page does.
const choices = useState<Record<string, string>>('docs-tab-choices', () => ({}));
const remembered = useLocalStorage(`rehearsal-docs-tabs-${SYNC}`, '', {
  initOnMounted: true,
  writeDefaults: false,
});

const chosen = computed(() => {
  const label = choices.value[SYNC] || remembered.value;
  return MANAGERS.find(manager => managerName(manager.label) === managerName(label)) ?? FIRST_MANAGER;
});

function choose(manager: Manager) {
  const name = managerName(manager.label);
  choices.value = { ...choices.value, [SYNC]: name };
  remembered.value = name;
}

const root = useTemplateRef<HTMLDivElement>('root');
const control = useTemplateRef<HTMLDivElement>('control');
const current = useTemplateRef<HTMLElement>('current');

const open = ref(false);
const hovering = ref(false);
const keyboardFocus = ref(false);
// The rows keep the order they opened in, the chosen manager first, so a row
// never moves under the pointer when it becomes the chosen one.
const order = ref<Manager[]>(MANAGERS);
const highlighted = ref(0);
const highlightedManager = computed(() => order.value[highlighted.value] ?? chosen.value);

const { start: scheduleClose, stop: cancelClose } = useTimeoutFn(() => {
  if (!keyboardFocus.value) open.value = false;
}, CLOSE_GRACE_MS, { immediate: false });

function show() {
  cancelClose();
  if (open.value) return;
  order.value = [chosen.value, ...MANAGERS.filter(manager => manager.label !== chosen.value.label)];
  highlighted.value = 0;
  open.value = true;
}

// Pointing opens the card after a rest; a click or the keyboard opens it at once.
const { start: scheduleOpen, stop: cancelOpen } = useTimeoutFn(() => {
  if (hovering.value) show();
}, OPEN_REST_MS, { immediate: false });

function close() {
  cancelClose();
  cancelOpen();
  open.value = false;
}

// A finger opens the card by tapping the pill, not by touching down on it.
function onPointerEnter(event: PointerEvent) {
  if (event.pointerType === 'touch') return;
  hovering.value = true;
  // Back on a card that is open or closing, it stays; a closed one waits for the rest.
  if (open.value) show();
  else scheduleOpen();
}

function onPointerLeave(event: PointerEvent) {
  if (event.pointerType === 'touch') return;
  hovering.value = false;
  cancelOpen();
  scheduleClose();
}

function onFocus() {
  keyboardFocus.value = control.value?.matches(':focus-visible') ?? false;
  show();
}

function onBlur() {
  keyboardFocus.value = false;
  if (!hovering.value) close();
}

onClickOutside(root, close);

onKeyStroke('Escape', () => {
  if (open.value) close();
});

function onKeydown(event: KeyboardEvent) {
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault();
    if (!open.value) {
      show();
      return;
    }
    const step = event.key === 'ArrowDown' ? 1 : -1;
    highlighted.value = (highlighted.value + step + order.value.length) % order.value.length;
    return;
  }
  if (event.key !== 'Enter' && event.key !== ' ') return;
  event.preventDefault();
  if (!open.value) {
    show();
    return;
  }
  copy(highlightedManager.value);
}

const copied = ref<string | null>(null);
const { start: settle } = useTimeoutFn(() => {
  copied.value = null;
}, COPIED_MS, { immediate: false });

// Each row's command, so a refused copy can select the one that was asked for.
const rows = new Map<string, HTMLElement>();

function keepRow(manager: Manager, element: Element | ComponentPublicInstance | null) {
  const node = element instanceof Element ? element : (element?.$el as Element | undefined);
  const code = node?.querySelector('code');
  if (code) rows.set(manager.label, code);
  else rows.delete(manager.label);
}

// The clipboard is asked directly rather than through a fallback, so a copy
// the browser refuses is known. Text in the pill cannot be dragged over, so
// the command is selected for the reader, ready for their own copy keys.
async function copy(manager: Manager) {
  try {
    await navigator.clipboard.writeText(command(manager));
    copied.value = manager.label;
    choose(manager);
    settle();
  }
  catch {
    copied.value = null;
    const target = open.value ? rows.get(manager.label) : current.value;
    if (target) window.getSelection()?.selectAllChildren(target);
    emit('failed');
  }
}

// The card fades in over the pill without growing, and its rows slide down
// into place after it, one by one; the highlight glides from row to row, and
// nothing moves for a reader who asked for less motion.
const reducedMotion = usePreferredReducedMotion();
const still = computed(() => reducedMotion.value === 'reduce');
const cardTransition = computed(() => (still.value ? { duration: 0 } : { duration: 0.16, ease: 'easeOut' as const }));
const glideTransition = computed(() => (still.value
  ? { duration: 0 }
  : { type: 'spring' as const, stiffness: 520, damping: 42, mass: 0.8 }));

function rowTransition(index: number) {
  return still.value ? { duration: 0 } : { duration: 0.22, ease: 'easeOut' as const, delay: 0.035 * index };
}
</script>
