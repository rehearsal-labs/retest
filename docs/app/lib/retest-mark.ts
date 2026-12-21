/**
 * Retest's mark: Rehearsal's plate, two arrows going round, and Rehearsal's
 * own mark in the middle, a test and the test again. Drawn in the Rehearsal
 * mark's 404-unit frame so the two marks match in size side by side.
 */
import { TRAIL_A } from '~/lib/rehearsal-mark';

// The arrows go round the plate's middle.
const CENTRE = 202;
const RADIUS = 116;

/** The arrows are as faint as Rehearsal's nearer trail bar. */
export const ARROWS_OPACITY = TRAIL_A.alpha;
export const ARROWS_WIDTH = 34;
/** The heads are stroked in their own colour this wide, which rounds their corners. */
export const HEAD_ROUNDING = 12;

// Each arrow takes half the circle less a gap at either end, and its head
// fills the gap ahead of it, so the two chase each other clockwise.
const GAP_DEGREES = 30;
const HEAD_LENGTH = 50;
const HEAD_HALF_WIDTH = 38;

type Point = readonly [number, number];

function onRing(degrees: number): Point {
  const angle = (degrees * Math.PI) / 180;
  return [CENTRE + RADIUS * Math.cos(angle), CENTRE + RADIUS * Math.sin(angle)];
}

function format([x, y]: Point): string {
  return `${x.toFixed(2)} ${y.toFixed(2)}`;
}

function arrowArc(fromDegrees: number, toDegrees: number): string {
  return `M${format(onRing(fromDegrees))} A${RADIUS} ${RADIUS} 0 0 1 ${format(onRing(toDegrees))}`;
}

// A triangle with its base across the arc's end and its tip pointing the way round.
function arrowHead(degrees: number): string {
  const angle = (degrees * Math.PI) / 180;
  const [x, y] = onRing(degrees);
  const along: Point = [-Math.sin(angle), Math.cos(angle)];
  const across: Point = [Math.cos(angle), Math.sin(angle)];
  const corner = (side: number): Point => [x + across[0] * HEAD_HALF_WIDTH * side, y + across[1] * HEAD_HALF_WIDTH * side];
  const tip: Point = [x + along[0] * HEAD_LENGTH, y + along[1] * HEAD_LENGTH];
  return `M${format(corner(1))} L${format(tip)} L${format(corner(-1))} Z`;
}

const ARROW_STARTS = [0, 180] as const;

export const ARROW_ARCS = ARROW_STARTS.map((start) => arrowArc(start + GAP_DEGREES, start + 180 - GAP_DEGREES));
export const ARROW_HEADS = ARROW_STARTS.map((start) => arrowHead(start + 180 - GAP_DEGREES));

// The box Rehearsal's trail bars and cursor fill in the 404 frame. The shrunk
// mark sits a little right of and below the plate's middle, so the trail bars
// on its left do not pull it off centre.
const REHEARSAL_BOX = { x: 83.08, y: 111.34, width: 245.86, height: 205.6 };
const INNER_X = 206;
const INNER_Y = 204;
/** The radius of the circle the shrunk mark fits in, clear of the arrows' inner edge. */
const INNER_RADIUS = 74;

const innerScale = INNER_RADIUS / Math.hypot(REHEARSAL_BOX.width / 2, REHEARSAL_BOX.height / 2);
const boxMiddleX = REHEARSAL_BOX.x + REHEARSAL_BOX.width / 2;
const boxMiddleY = REHEARSAL_BOX.y + REHEARSAL_BOX.height / 2;

export const INNER_TRANSFORM = `translate(${INNER_X} ${INNER_Y}) scale(${innerScale.toFixed(4)}) translate(${(-boxMiddleX).toFixed(2)} ${(-boxMiddleY).toFixed(2)})`;
