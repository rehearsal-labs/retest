<template>
  <!-- Playwright compatible, in the slabs of rehearsal.dev's "How Rehearsal
       works": the logo's cursor lies back as two solid slabs, Playwright's on
       top with its mark and Retest's under it. Playwright's slab floats, then
       settles onto Retest's and thins to a dashed outline while Retest's slab
       lights in the chapter's colour: the same tests, verified by Retest. The
       light fades, Playwright's slab lifts again, and it starts over. It
       plays while in view; a reader who asked for less motion sees it
       settled and lit, still. -->
  <RetestChapterStage chapter="playwright">
    <div ref="root" aria-hidden="true" class="absolute inset-0">
      <div ref="glow" class="compat-glow absolute inset-0 text-emerald-500 opacity-0 dark:text-emerald-400" />
      <canvas ref="canvas" class="absolute inset-0 size-full" />
      <span ref="specLabel" :class="LABEL">
        <BrandMark brandColor class="size-3.5 shrink-0" name="playwright" />
        tests/*.spec.ts
      </span>
      <span ref="runLabel" :class="LABEL">
        <span class="size-2 shrink-0 rounded-full bg-current text-emerald-500 dark:text-emerald-400" />
        npx retest verify
      </span>
      <!-- The page resolves the colours, so the canvas draws in the theme's
           own values in either colour mode. -->
      <span ref="probes" class="hidden">
        <span v-for="probe in PROBES" :key="probe" :class="probe" />
      </span>
    </div>
  </RetestChapterStage>
</template>

<script setup lang="ts">
import { ARROW } from '~/lib/rehearsal-mark';
import { BRAND_ICONS } from '~/utils/brand-icons';

type Point = { x: number; y: number };
type Slab = { top: Point[]; bottom: Point[]; faceDepth: number; baseDepth: number };
type Project = (point: Point, depth: number) => Point;
type Bounds = { left: number; right: number; top: number; bottom: number };

// The two labels, placed by the drawing over and under the block.
const LABEL = 'absolute top-0 left-0 flex items-center gap-1.5 rounded-full border border-border bg-background px-2.5 py-1 '
  + 'font-mono text-13 whitespace-nowrap text-foreground opacity-0 shadow-sm shadow-foreground/5 transition-opacity duration-500 '
  + 'dark:bg-surface-1';

// Whole class names, so Tailwind emits every colour the canvas reads: the
// outline, the dashed outline, a slab's face, its sides, the lit slab's dark,
// middle and light stops, and the ink printed on the lit face.
const PROBES = [
  'text-foreground',
  'text-muted-foreground',
  'text-background dark:text-surface-2',
  'text-surface-2 dark:text-surface-1',
  'text-emerald-700',
  'text-emerald-500',
  'text-emerald-300',
  'text-emerald-950',
] as const;

/** The middle of the logo's cursor in its 404-unit box, and how wide it is there. */
const CENTRE: Point = { x: 226, y: 214 };
const SHAPE_WIDTH = 214;
const CURVE_STEPS = 10;
/** The dots on a lit slab's sides, in the logo's units, as on rehearsal.dev. */
const DOT_SPACING = 6;
const DOT_ROWS = [0.2, 0.4, 0.6, 0.8];
const GLOW_BLUR = 26;
/** In slab widths: a slab's thickness, the gap above Retest's while Playwright's floats and once it settles, and how far off the eye stands. */
const THICK = 0.08;
const GAP = { floating: 0.36, settled: 0.03 };
const PERSPECTIVE = 6.4;
/** The block lying back and turned, as on rehearsal.dev, in radians. */
const TILT: Point = { x: (52 * Math.PI) / 180, y: (-40 * Math.PI) / 180 };
/** How much of the stage the block may take at its tallest, while Playwright's slab floats; the rest is the labels' room. */
const ROOM = { width: 0.6, height: 0.56 };
/**
 * Where Playwright's mark and Retest's name are printed on the faces, in the
 * logo's units. The mark is turned back against the block's turn so it stands
 * level; the name runs beside the cursor's front edge, far enough in to stay
 * clear of Playwright's outline once it settles.
 */
const MARK = { at: { x: 214, y: 186 }, size: 54, angle: -TILT.y };
const NAME = { from: { x: 182, y: 180 }, size: 24, angle: Math.atan2(169.5, 63.9) };
/** One play in milliseconds: the drop, the light coming up, the light going and the lift; the still picture shows HELD. */
const AT = { drop: [700, 2300], light: [2000, 2800], dim: [5600, 6400], lift: [6200, 7700], loop: 8200 } as const;
const HELD = 4000;
const MAX_STEP_MS = 64;

const root = useTemplateRef<HTMLDivElement>('root');
const glow = useTemplateRef<HTMLDivElement>('glow');
const canvas = useTemplateRef<HTMLCanvasElement>('canvas');
const probes = useTemplateRef<HTMLSpanElement>('probes');
const specLabel = useTemplateRef<HTMLSpanElement>('specLabel');
const runLabel = useTemplateRef<HTMLSpanElement>('runLabel');

const visible = useElementVisibility(root);
const motionPreference = usePreferredReducedMotion();
const still = computed(() => motionPreference.value === 'reduce');
const colorMode = useColorMode();
const { width, height } = useElementSize(root);
const { pixelRatio } = useDevicePixelRatio();

let context: CanvasRenderingContext2D | null = null;
// A second canvas to draw Playwright's slab on whole, so as it thins to its
// outline it fades as one piece instead of showing its sides through its face.
const sheet = import.meta.client ? document.createElement('canvas') : null;
let sheetContext: CanvasRenderingContext2D | null = null;
let colours: string[] = [];
let font = 'sans-serif';
let mark: Path2D | null = null;
let clock = 0;

/** The cursor's outline as points around its middle, in the logo's units. */
function outline(): Point[] {
  const tokens = ARROW.match(/[MCLZ]|-?\d*\.?\d+/g) ?? [];
  const points: Point[] = [];
  let index = 0;
  let at: Point = { x: 0, y: 0 };
  const take = (): Point => {
    const point = { x: Number(tokens[index]), y: Number(tokens[index + 1]) };
    index += 2;
    return point;
  };
  while (index < tokens.length) {
    const command = tokens[index];
    index += 1;
    if (command === 'M' || command === 'L') {
      at = take();
      points.push(at);
    }
    else if (command === 'C') {
      const [first, second, to] = [take(), take(), take()];
      for (let step = 1; step <= CURVE_STEPS; step++) {
        const t = step / CURVE_STEPS;
        const u = 1 - t;
        const weights = [u ** 3, 3 * u * u * t, 3 * u * t * t, t ** 3] as const;
        points.push({
          x: weights[0] * at.x + weights[1] * first.x + weights[2] * second.x + weights[3] * to.x,
          y: weights[0] * at.y + weights[1] * first.y + weights[2] * second.y + weights[3] * to.y,
        });
      }
      at = to;
    }
  }
  // The path closes on its first point; one copy is enough.
  const [first] = points;
  const last = points.at(-1);
  if (first && last && Math.hypot(first.x - last.x, first.y - last.y) < 0.01) points.pop();
  return points.map(point => ({ x: point.x - CENTRE.x, y: point.y - CENTRE.y }));
}

const SHAPE = outline();

/** Points evenly apart along the cursor's edge, the first `start` units in. */
function alongEdge(start: number): Point[] {
  const points: Point[] = [];
  let walked = start;
  SHAPE.forEach((from, index) => {
    const to = SHAPE[(index + 1) % SHAPE.length] ?? from;
    const length = Math.hypot(to.x - from.x, to.y - from.y);
    for (; walked < length; walked += DOT_SPACING) {
      const share = walked / length;
      points.push({ x: from.x + (to.x - from.x) * share, y: from.y + (to.y - from.y) * share });
    }
    walked -= length;
  });
  return points;
}

// The dots on a lit slab's sides: the even rows, then the odd rows half a step
// along, so they run on the slant.
const EDGE_DOTS = [alongEdge(0), alongEdge(DOT_SPACING / 2)];

function eased(amount: number): number {
  const clamped = Math.min(1, Math.max(0, amount));
  return clamped < 0.5 ? 4 * clamped ** 3 : 1 - (-2 * clamped + 2) ** 3 / 2;
}

/** 0 before `up`, 1 between it and `down`, 0 after `down`, eased on both slopes. */
function phase(time: number, up: readonly [number, number], down: readonly [number, number]): number {
  if (time < down[0]) return eased((time - up[0]) / (up[1] - up[0]));
  return 1 - eased((time - down[0]) / (down[1] - down[0]));
}

function readColours(): void {
  const spans = probes.value?.children;
  if (spans) colours = Array.from(spans, span => getComputedStyle(span).color);
  if (root.value) font = getComputedStyle(root.value).fontFamily;
}

function sizeCanvas(): void {
  const element = canvas.value;
  const box = root.value;
  if (!element || !box || !sheet || box.clientWidth === 0) return;
  const ratio = Math.min(2, pixelRatio.value);
  for (const surface of [element, sheet]) {
    surface.width = Math.round(box.clientWidth * ratio);
    surface.height = Math.round(box.clientHeight * ratio);
  }
  context = element.getContext('2d');
  sheetContext = sheet.getContext('2d');
  context?.setTransform(ratio, 0, 0, ratio, 0, 0);
  sheetContext?.setTransform(ratio, 0, 0, ratio, 0, 0);
}

/** Where a point on a slab lands on screen: turned with the block, tipped back, seen in perspective, then scaled to the stage. */
function projector(tilt: Point, scale: number, centre: Point): Project {
  const [cosZ, sinZ] = [Math.cos(tilt.y), Math.sin(tilt.y)];
  const [cosX, sinX] = [Math.cos(tilt.x), Math.sin(tilt.x)];
  return (point, depth) => {
    const x = point.x / SHAPE_WIDTH;
    const y = point.y / SHAPE_WIDTH;
    const turnedX = x * cosZ - y * sinZ;
    const turnedY = x * sinZ + y * cosZ;
    const near = PERSPECTIVE / (PERSPECTIVE - turnedY * sinX - depth * cosX);
    return { x: centre.x + turnedX * near * scale, y: centre.y + (turnedY * cosX - depth * sinX) * near * scale };
  };
}

function slabAt(project: Project, baseDepth: number): Slab {
  const faceDepth = baseDepth + THICK;
  return {
    faceDepth,
    baseDepth,
    top: SHAPE.map(point => project(point, faceDepth)),
    bottom: SHAPE.map(point => project(point, baseDepth)),
  };
}

function bounds(points: Point[]): Bounds {
  const xs = points.map(point => point.x);
  const ys = points.map(point => point.y);
  return { left: Math.min(...xs), right: Math.max(...xs), top: Math.min(...ys), bottom: Math.max(...ys) };
}

/** The box the two slabs take while Playwright's floats, their tallest pose. */
function reach(project: Project): Bounds {
  return bounds([slabAt(project, 0), slabAt(project, THICK + GAP.floating)].flatMap(slab => [...slab.top, ...slab.bottom]));
}

function tracePolygon(draw: CanvasRenderingContext2D, points: Point[]): void {
  draw.beginPath();
  points.forEach((point, index) => (index === 0 ? draw.moveTo(point.x, point.y) : draw.lineTo(point.x, point.y)));
  draw.closePath();
}

/** The slab's sides as one path, every wall wound the same way so overlapping walls never cancel. */
function traceWalls(draw: CanvasRenderingContext2D, slab: Slab): void {
  draw.beginPath();
  slab.top.forEach((corner, index) => {
    const next = (index + 1) % slab.top.length;
    const wall = [corner, slab.top[next] ?? corner, slab.bottom[next] ?? corner, slab.bottom[index] ?? corner];
    const area = wall.reduce((sum, here, at) => {
      const there = wall[(at + 1) % wall.length] ?? here;
      return sum + here.x * there.y - there.x * here.y;
    }, 0);
    if (area < 0) wall.reverse();
    wall.forEach((point, at) => (at === 0 ? draw.moveTo(point.x, point.y) : draw.lineTo(point.x, point.y)));
    draw.closePath();
  });
}

/** The two points on the slab's face furthest left and right, where its sides show their upright edges. */
function ends(slab: Slab): [number, number] {
  let left = 0;
  let right = 0;
  slab.top.forEach((point, index) => {
    if (point.x < (slab.top[left]?.x ?? Infinity)) left = index;
    if (point.x > (slab.top[right]?.x ?? -Infinity)) right = index;
  });
  return [left, right];
}

function traceUprights(draw: CanvasRenderingContext2D, slab: Slab): void {
  draw.beginPath();
  for (const index of ends(slab)) {
    const from = slab.top[index];
    const to = slab.bottom[index];
    if (!from || !to) continue;
    draw.moveTo(from.x, from.y);
    draw.lineTo(to.x, to.y);
  }
}

/**
 * A solid slab, as rehearsal.dev draws one: its sides, a line along its foot,
 * its upright edges, then its face. A lit slab's face fills with emerald and
 * its sides take dots of it; the face, drawn last, covers the dots behind it.
 */
function paintSolid(draw: CanvasRenderingContext2D, slab: Slab, project: Project, lit: number): void {
  const [line = 'black', , face = 'white', side = 'white', dark = side, middle = side, light = side] = colours;
  const walls = () => {
    draw.fillStyle = side;
    traceWalls(draw, slab);
    draw.fill();
  };

  draw.lineJoin = 'round';
  draw.lineWidth = 1.5;
  draw.strokeStyle = lit > 0.5 ? dark : line;
  // The foot's outline, half covered by the sides again so only its outer
  // half stays: a clean line along the bottom of the slab.
  walls();
  tracePolygon(draw, slab.bottom);
  draw.stroke();
  walls();
  traceUprights(draw, slab);
  draw.stroke();

  if (lit > 0.01) {
    draw.globalAlpha = lit;
    draw.fillStyle = middle;
    DOT_ROWS.forEach((row, at) => {
      const depth = slab.faceDepth - (slab.faceDepth - slab.baseDepth) * row;
      for (const dot of EDGE_DOTS[at % 2] ?? []) {
        const spot = project(dot, depth);
        draw.beginPath();
        draw.arc(spot.x, spot.y, 1, 0, Math.PI * 2);
        draw.fill();
      }
    });
    draw.globalAlpha = 1;
  }

  draw.fillStyle = face;
  tracePolygon(draw, slab.top);
  draw.fill();
  if (lit > 0.01) {
    const [leftIndex, rightIndex] = ends(slab);
    const colour = draw.createLinearGradient(slab.top[leftIndex]?.x ?? 0, 0, slab.top[rightIndex]?.x ?? 1, 0);
    colour.addColorStop(0, middle);
    colour.addColorStop(1, light);
    draw.globalAlpha = lit;
    draw.fillStyle = colour;
    draw.shadowColor = middle;
    draw.shadowBlur = GLOW_BLUR * lit;
    draw.fill();
    draw.shadowBlur = 0;
    draw.globalAlpha = 1;
  }
  draw.stroke();
}

/** Playwright's slab once it has settled: a dashed outline, so Retest's lit slab shows through it. */
function paintGhost(draw: CanvasRenderingContext2D, slab: Slab, strength: number): void {
  const [, dashed = 'gray'] = colours;
  draw.globalAlpha = strength;
  draw.setLineDash([3, 4]);
  draw.lineWidth = 1;
  draw.strokeStyle = dashed;
  tracePolygon(draw, slab.top);
  draw.stroke();
  traceUprights(draw, slab);
  draw.stroke();
  draw.setLineDash([]);
  draw.globalAlpha = 1;
}

/**
 * Draws on a slab's face as if printed on it: the face's own frame around
 * `at`, in the logo's units, measured from how the projection moves there.
 */
function printOn(draw: CanvasRenderingContext2D, project: Project, depth: number, at: Point, paint: () => void): void {
  const step = 10;
  const origin = project({ x: at.x - CENTRE.x, y: at.y - CENTRE.y }, depth);
  const across = project({ x: at.x - CENTRE.x + step, y: at.y - CENTRE.y }, depth);
  const down = project({ x: at.x - CENTRE.x, y: at.y - CENTRE.y + step }, depth);
  draw.save();
  draw.transform(
    (across.x - origin.x) / step,
    (across.y - origin.y) / step,
    (down.x - origin.x) / step,
    (down.y - origin.y) / step,
    origin.x,
    origin.y,
  );
  paint();
  draw.restore();
}

/** Ink printed on a face: the outline's colour on a plain face, deep emerald on a lit one. */
function inked(draw: CanvasRenderingContext2D, lit: number, paint: () => void): void {
  const [line = 'black', , , , , , , ink = 'black'] = colours;
  for (const [colour, strength] of [[line, 1 - lit], [ink, lit]] as const) {
    if (strength < 0.01) continue;
    draw.globalAlpha = strength;
    draw.fillStyle = colour;
    paint();
  }
  draw.globalAlpha = 1;
}

function paintMark(draw: CanvasRenderingContext2D, project: Project, slab: Slab, lit: number): void {
  if (!mark && import.meta.client) mark = new Path2D(BRAND_ICONS.playwright.path);
  const path = mark;
  if (!path) return;
  printOn(draw, project, slab.faceDepth, MARK.at, () => {
    draw.rotate(MARK.angle);
    draw.scale(MARK.size / 24, MARK.size / 24);
    draw.translate(-12, -12);
    inked(draw, lit, () => draw.fill(path));
  });
}

function paintName(draw: CanvasRenderingContext2D, project: Project, slab: Slab, lit: number): void {
  draw.save();
  tracePolygon(draw, slab.top);
  draw.clip();
  printOn(draw, project, slab.faceDepth, NAME.from, () => {
    draw.rotate(NAME.angle);
    draw.font = `600 ${NAME.size}px ${font}`;
    draw.textBaseline = 'alphabetic';
    inked(draw, lit, () => draw.fillText('Retest', 0, 0));
  });
  draw.restore();
}

/** The spec files stand over Playwright's slab and go down with it; the command stands under Retest's. */
function placeLabels(retest: Slab, playwright: Slab, box: { width: number; height: number }): void {
  const margin = 10;
  const space = 12;
  const over = bounds(playwright.top);
  const under = bounds(retest.bottom);
  const spots = [
    { element: specLabel.value, middle: (over.left + over.right) / 2, edge: over.top, above: true },
    { element: runLabel.value, middle: (under.left + under.right) / 2, edge: under.bottom, above: false },
  ];
  for (const { element, middle, edge, above } of spots) {
    if (!element) continue;
    const size = { width: element.offsetWidth, height: element.offsetHeight };
    const x = Math.min(box.width - size.width - margin, Math.max(margin, middle - size.width / 2));
    const y = Math.min(box.height - size.height - margin, Math.max(margin, above ? edge - size.height - space : edge + space));
    element.style.transform = `translate(${x}px, ${y}px)`;
    element.style.opacity = '1';
  }
}

function frame(delta: number): void {
  const draw = context;
  const box = root.value;
  if (!draw || !box || box.clientWidth === 0) return;
  clock += delta;
  const time = still.value ? HELD : clock % AT.loop;
  const drop = phase(time, AT.drop, AT.lift);
  const lit = phase(time, AT.light, AT.dim);

  // The block is sized and centred by its tallest pose, so it holds still
  // while Playwright's slab drops.
  const area = { width: box.clientWidth, height: box.clientHeight };
  const rest = reach(projector(TILT, 1, { x: 0, y: 0 }));
  const scale = Math.min(
    (area.width * ROOM.width) / (rest.right - rest.left),
    (area.height * ROOM.height) / (rest.bottom - rest.top),
  );
  const centre = {
    x: area.width / 2 - ((rest.left + rest.right) / 2) * scale,
    y: area.height / 2 - ((rest.top + rest.bottom) / 2) * scale,
  };
  const project = projector(TILT, scale, centre);

  const gap = GAP.settled + (GAP.floating - GAP.settled) * (1 - drop);
  const retest = slabAt(project, 0);
  const playwright = slabAt(project, THICK + gap);

  draw.clearRect(0, 0, area.width, area.height);
  paintSolid(draw, retest, project, lit);
  paintName(draw, project, retest, lit);

  // Dashed lines down from Playwright's ends to the spot on Retest's face it
  // lands on, gone once it has.
  const [, dashed = 'gray'] = colours;
  draw.globalAlpha = 1 - drop;
  draw.setLineDash([2, 4]);
  draw.lineWidth = 1;
  draw.strokeStyle = dashed;
  draw.beginPath();
  for (const index of ends(playwright)) {
    const from = playwright.bottom[index];
    const to = retest.top[index];
    if (!from || !to) continue;
    draw.moveTo(from.x, from.y);
    draw.lineTo(to.x, to.y);
  }
  draw.stroke();
  draw.setLineDash([]);
  draw.globalAlpha = 1;

  // Playwright's slab, whole, then thinning to its outline as Retest's lights.
  if (lit < 0.02 || !sheet || !sheetContext) {
    paintSolid(draw, playwright, project, 0);
  }
  else if (lit < 0.98) {
    sheetContext.clearRect(0, 0, area.width, area.height);
    paintSolid(sheetContext, playwright, project, 0);
    draw.globalAlpha = 1 - lit;
    draw.drawImage(sheet, 0, 0, area.width, area.height);
    draw.globalAlpha = 1;
  }
  if (lit > 0.02) paintGhost(draw, playwright, lit);
  paintMark(draw, project, playwright, lit);

  if (glow.value) {
    const face = bounds(retest.top);
    glow.value.style.opacity = String(lit);
    glow.value.style.setProperty('--glow-x', `${(face.left + face.right) / 2}px`);
    glow.value.style.setProperty('--glow-y', `${(face.top + face.bottom) / 2}px`);
  }
  placeLabels(retest, playwright, area);
}

const loop = useRafFn(({ delta }) => frame(Math.min(delta, MAX_STEP_MS)), { immediate: false });

// Drawn every frame while in view; a reader who asked for less motion gets
// one drawing, made again only when the stage or the colours change.
watch([visible, still], ([inView, isStill]) => {
  if (inView && !isStill) loop.resume();
  else loop.pause();
  if (isStill) frame(0);
}, { immediate: true });

watch([width, height, pixelRatio], async () => {
  await nextTick();
  sizeCanvas();
  frame(0);
});

watch(() => colorMode.value, async () => {
  await nextTick();
  readColours();
  frame(0);
});

onMounted(() => {
  readColours();
  sizeCanvas();
  frame(0);
});
</script>

<style scoped>
.compat-glow {
  background: radial-gradient(
    40% 46% at var(--glow-x, 50%) var(--glow-y, 60%),
    color-mix(in oklch, currentColor 20%, transparent),
    transparent 100%
  );
  transition: opacity 120ms linear;
}
</style>
