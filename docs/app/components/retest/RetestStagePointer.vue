<template>
  <!-- The pointer Retest moves on a window: it glides to the element a click
       names, its tip on the element's centre, where Retest's input lands, and
       presses it. It sets off from the window's lower right the first time it
       shows in a run, and stays where it last clicked while the test is
       elsewhere. -->
  <span
    ref="arrow"
    class="pointer-events-none absolute top-0 left-0 z-20"
    :class="[shown ? 'opacity-100' : 'opacity-0', jumping ? 'transition-none' : GLIDE]"
    :style="{ translate: `${place.x - TIP.x}px ${place.y - TIP.y}px` }"
  >
    <svg
      class="size-4 transition-transform duration-100 ease-out motion-reduce:transition-none"
      :class="pressed ? 'scale-80' : 'scale-100'"
      fill="none"
      viewBox="0 0 16 16"
      xmlns="http://www.w3.org/2000/svg"
    >
      <path
        class="fill-foreground stroke-background"
        d="M3.5 1.5v11.6l2.9-2.8 1.8 4.3 2-.8-1.8-4.3h4.1z"
        stroke-linejoin="round"
        stroke-width="1.1"
      />
    </svg>
  </span>
</template>

<script setup lang="ts">
const props = defineProps<{
  /** The window's screen, which the pointer is drawn over and measured in. */
  container: HTMLElement | null;
  /** The `data-stage-target` of the element to point at, or none while the test acts elsewhere. */
  target: string | null;
  pressed: boolean;
}>();

/** How the pointer moves to its next target and shows or hides. */
const GLIDE = 'transition-[translate,opacity] duration-300 ease-out motion-reduce:transition-none';
/** Where the arrow's tip sits in its 16 pixel drawing. */
const TIP = { x: 3.5, y: 1.5 };

const arrow = useTemplateRef<HTMLSpanElement>('arrow');
const place = ref({ x: 0, y: 0 });
const shown = ref(false);
const jumping = ref(false);
let started = false;

function centreOf(target: string): { x: number; y: number } | null {
  const container = props.container;
  const element = container?.querySelector(`[data-stage-target="${target}"]`);
  if (!container || !element) return null;
  const outer = container.getBoundingClientRect();
  const inner = element.getBoundingClientRect();
  return { x: inner.left - outer.left + inner.width / 2, y: inner.top - outer.top + inner.height / 2 };
}

async function follow(): Promise<void> {
  const { container, target } = props;
  if (target === null) {
    shown.value = false;
    started = false;
    return;
  }
  const centre = centreOf(target);
  if (centre === null || container === null) return;
  if (!started) {
    // The rest position is drawn without a transition and read back before the
    // move, so the browser has it as the place the glide sets off from.
    started = true;
    jumping.value = true;
    place.value = { x: container.clientWidth * 0.86, y: container.clientHeight * 0.92 };
    await nextTick();
    arrow.value?.getBoundingClientRect();
    jumping.value = false;
  }
  place.value = centre;
  shown.value = true;
}

watch(() => props.target, () => nextTick(follow), { immediate: true });
useResizeObserver(() => props.container, () => {
  if (props.target !== null) void follow();
});
</script>
