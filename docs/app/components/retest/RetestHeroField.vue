<template>
  <!-- The opening's ground, as on rehearsal.dev: a fine grid of round dots,
       brightest around the heading and fading out from it. Now and then a
       slow ring of light crosses the grid, the pointer lifts the dots near
       it, and rings of colour spread from spots to the sides of the words, a
       few seconds apart, and from the reader's own clicks. The canvas is
       decoration and never takes the pointer. -->
  <div ref="root" aria-hidden="true" class="pointer-events-none absolute inset-0">
    <canvas
      ref="canvas"
      class="absolute inset-0 block size-full transition-opacity duration-1000 motion-reduce:transition-none"
      :class="ready ? 'opacity-100' : 'opacity-0'"
    />
    <!-- The page resolves the ink and the hues, so the canvas draws in the
         theme's own values in either colour mode. -->
    <span ref="probes" class="hidden">
      <span v-for="probe in PROBES" :key="probe" :class="probe" />
    </span>
  </div>
</template>

<script setup lang="ts">
type SubagentHue = 'sky' | 'emerald' | 'violet' | 'teal' | 'indigo' | 'orange';

type Point = { x: number; y: number };
type Ripple = { x: number; y: number; colour: string; born: number };

const props = withDefaults(defineProps<{
  /** The distance between two dots, in CSS pixels. */
  gap?: number;
  /** Where the heading stands in the box: the grid is brightest there and the rings of light start there. */
  focus?: () => Point | null;
  /** Let the pointer lift the dots near it. */
  interactive?: boolean;
  /** The share of the box's width, centred, kept clear of the rings that start on their own. */
  clear?: number;
}>(), { gap: 20, focus: undefined, interactive: true, clear: 0.56 });

// Whole class names, so Tailwind emits every colour the field reads: the ink
// first, then one hue for each of the subagents' cursors.
const PROBES = [
  'text-foreground',
  'text-sky-500 dark:text-sky-400',
  'text-emerald-500 dark:text-emerald-400',
  'text-violet-500 dark:text-violet-400',
  'text-teal-500 dark:text-teal-300',
  'text-indigo-500 dark:text-indigo-400',
  'text-orange-500 dark:text-orange-400',
] as const;
const HUE_PROBE: Record<SubagentHue, number> = { sky: 1, emerald: 2, violet: 3, teal: 4, indigo: 5, orange: 6 };

/** A dot's ink near the logo and far from it. */
const INK = { near: 0.42, far: 0.08 };
/** How far the brightness reaches from the logo, as shares of the box's width and height. */
const REACH = { x: 0.52, y: 0.9 };
const DOT_RADIUS = 0.95;
/** The slow ring of light from the logo: how often it leaves, how fast it travels and how wide it is. */
const PULSE = { everyMs: 7000, speed: 0.14, width: 60, gain: 0.16 };
/** The pointer lifts the dots within this reach by up to this much. */
const POINTER = { reach: 130, gain: 0.26 };
/** A click's ring in the subagent's hue. */
const RIPPLE = { lifeMs: 1600, speed: 0.24, width: 16, gain: 0.95 };
/** A frame after a stall steps the clock by no more than this. */
const MAX_STEP_MS = 64;

const root = useTemplateRef<HTMLDivElement>('root');
const canvas = useTemplateRef<HTMLCanvasElement>('canvas');
const probes = useTemplateRef<HTMLSpanElement>('probes');

const ready = ref(false);

const colorMode = useColorMode();
const { width, height } = useElementSize(root);
const { pixelRatio } = useDevicePixelRatio();
const motion = usePreferredReducedMotion();
const visibility = useDocumentVisibility();
const inView = ref(false);

useIntersectionObserver(root, ([entry]) => {
  inView.value = entry?.isIntersecting ?? false;
}, { threshold: 0 });

const still = computed(() => motion.value === 'reduce');
const awake = computed(() => inView.value && visibility.value === 'visible' && !still.value);

let context: CanvasRenderingContext2D | null = null;
let ink = 'white';
let hues: string[] = [];
let xs = new Float32Array(0);
let ys = new Float32Array(0);
/** Each dot's resting ink and its distance from the logo. */
let rest = new Float32Array(0);
let fromFocus = new Float32Array(0);
let focusAt: Point = { x: 0, y: 0 };
let clock = 0;
let pointer: Point | null = null;
let ripples: Ripple[] = [];

function readColours(): void {
  const spans = probes.value?.children;
  if (!spans) return;
  const colours = Array.from(spans, span => getComputedStyle(span).color);
  ink = colours[0] ?? ink;
  hues = colours;
}

function layOut(): void {
  const element = canvas.value;
  if (!element || width.value === 0 || height.value === 0) return;
  const ratio = Math.min(2, pixelRatio.value);
  element.width = Math.round(width.value * ratio);
  element.height = Math.round(height.value * ratio);
  context = element.getContext('2d');
  context?.setTransform(ratio, 0, 0, ratio, 0, 0);

  focusAt = props.focus?.() ?? { x: width.value / 2, y: height.value * 0.2 };
  // The grid is centred on the logo, so a column of dots runs through it.
  const startX = focusAt.x - Math.floor(focusAt.x / props.gap) * props.gap;
  const startY = focusAt.y - Math.floor(focusAt.y / props.gap) * props.gap;
  const columns = Math.ceil((width.value - startX) / props.gap);
  const rows = Math.ceil((height.value - startY) / props.gap);
  const count = columns * rows;
  xs = new Float32Array(count);
  ys = new Float32Array(count);
  rest = new Float32Array(count);
  fromFocus = new Float32Array(count);
  const reachX = width.value * REACH.x;
  const reachY = height.value * REACH.y;
  for (let row = 0, index = 0; row < rows; row++) {
    for (let column = 0; column < columns; column++, index++) {
      const x = startX + column * props.gap;
      const y = startY + row * props.gap;
      const spread = Math.min(1, Math.hypot((x - focusAt.x) / reachX, (y - focusAt.y) / reachY));
      xs[index] = x;
      ys[index] = y;
      rest[index] = INK.far + (INK.near - INK.far) * (1 - spread) ** 1.6;
      fromFocus[index] = Math.hypot(x - focusAt.x, y - focusAt.y);
    }
  }
  draw();
  ready.value = true;
}

/** The ring of light's radius now, and how much of its light is left; none between rings. */
function pulseNow(): { radius: number; left: number } | null {
  if (still.value) return null;
  const radius = (clock % PULSE.everyMs) * PULSE.speed;
  const across = Math.max(focusAt.x, width.value - focusAt.x);
  const down = Math.max(focusAt.y, height.value - focusAt.y);
  const farthest = Math.hypot(across, down);
  if (radius > farthest) return null;
  return { radius, left: 1 - radius / farthest };
}

function draw(): void {
  if (!context) return;
  context.clearRect(0, 0, width.value, height.value);
  const pulse = pulseNow();
  ripples = ripples.filter(ripple => clock - ripple.born < RIPPLE.lifeMs);
  const lit: Array<{ index: number; strength: number; colour: string }> = [];

  context.fillStyle = ink;
  for (let index = 0; index < xs.length; index++) {
    const x = xs[index] ?? 0;
    const y = ys[index] ?? 0;
    let alpha = rest[index] ?? 0;
    if (pulse) {
      const off = ((fromFocus[index] ?? 0) - pulse.radius) / PULSE.width;
      alpha += PULSE.gain * pulse.left * Math.exp(-off * off);
    }
    if (pointer) {
      const distance = Math.hypot(x - pointer.x, y - pointer.y);
      if (distance < POINTER.reach) alpha += POINTER.gain * (1 - distance / POINTER.reach) ** 2;
    }
    let strongest = 0;
    let colour = '';
    for (const ripple of ripples) {
      const age = clock - ripple.born;
      const off = (Math.hypot(x - ripple.x, y - ripple.y) - age * RIPPLE.speed) / RIPPLE.width;
      const strength = RIPPLE.gain * (1 - age / RIPPLE.lifeMs) * Math.exp(-off * off);
      if (strength > strongest) {
        strongest = strength;
        colour = ripple.colour;
      }
    }
    if (strongest > 0.04) lit.push({ index, strength: strongest, colour });
    context.globalAlpha = Math.min(1, alpha);
    context.beginPath();
    context.arc(x, y, DOT_RADIUS, 0, Math.PI * 2);
    context.fill();
  }

  // A ring's dots are drawn again over the grid, larger and in the hue.
  for (const dot of lit) {
    context.fillStyle = dot.colour;
    context.globalAlpha = Math.min(1, dot.strength);
    context.beginPath();
    context.arc(xs[dot.index] ?? 0, ys[dot.index] ?? 0, DOT_RADIUS + 0.75 * dot.strength, 0, Math.PI * 2);
    context.fill();
  }
  context.globalAlpha = 1;
}

/** A ring of dots in the hue spreads from the spot. */
function touch(x: number, y: number, hue?: SubagentHue): void {
  if (still.value) return;
  const colour = (hue && hues[HUE_PROBE[hue]]) || ink;
  ripples.push({ x, y, colour, born: clock });
}

const { pause, resume } = useRafFn(({ delta }) => {
  clock += Math.min(delta, MAX_STEP_MS);
  if (clock >= nextAuto) {
    rippleSomewhere();
    nextAuto = clock + AUTO.minMs + Math.random() * (AUTO.maxMs - AUTO.minMs);
  }
  draw();
}, { immediate: false });

watch(awake, (isAwake) => {
  if (isAwake) resume();
  else pause();
});

useEventListener(window, 'pointermove', (event: PointerEvent) => {
  if (!props.interactive || event.pointerType === 'touch') return;
  const box = root.value?.getBoundingClientRect();
  if (!box) return;
  pointer = { x: event.clientX - box.left, y: event.clientY - box.top };
}, { passive: true });

useEventListener(document, 'pointerleave', () => {
  pointer = null;
});

// A click of the reader's own sends a ring too, in the next hue round the
// wheel, the way a subagent's click does. Anywhere in the opening counts,
// the words and the buttons included.
const READER_HUES: SubagentHue[] = ['sky', 'violet', 'emerald', 'orange', 'teal', 'indigo'];
let readerClicks = 0;

useEventListener(window, 'pointerdown', (event: PointerEvent) => {
  const box = root.value?.getBoundingClientRect();
  if (!box) return;
  const x = event.clientX - box.left;
  const y = event.clientY - box.top;
  if (x < 0 || y < 0 || x > box.width || y > box.height) return;
  touch(x, y, READER_HUES[readerClicks++ % READER_HUES.length]);
}, { passive: true });

// Rings start on their own at random spots beside the words, in random hues,
// a little over two seconds apart on average.
const AUTO = { minMs: 1200, maxMs: 3200 };
const AUTO_HUES: SubagentHue[] = ['sky', 'violet', 'emerald', 'orange', 'teal', 'indigo'];
let nextAuto = AUTO.minMs;

function rippleSomewhere(): void {
  const side = (1 - props.clear) / 2;
  const across = Math.random() * side * width.value;
  const x = Math.random() < 0.5 ? across : width.value - across;
  const y = height.value * (0.1 + Math.random() * 0.6);
  touch(x, y, AUTO_HUES[Math.floor(Math.random() * AUTO_HUES.length)]);
}

watch([width, height, pixelRatio], layOut);

watch(() => colorMode.value, async () => {
  await nextTick();
  readColours();
  draw();
});

onMounted(() => {
  readColours();
  layOut();
  if (awake.value) resume();
});
</script>
