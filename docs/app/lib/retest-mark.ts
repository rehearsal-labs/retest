/**
 * Retest's mark: Rehearsal's plate and cursor, the cursor riding a ring, a
 * test and the test again. Drawn in the Rehearsal mark's 404-unit frame so the
 * two marks match in size side by side.
 */
import { TRAIL_A } from '~/lib/rehearsal-mark';

// The ring sits a little up and right of the plate's middle, so the white
// cursor at its lower left does not pull the mark off centre.
const RING_X = 206;
const RING_Y = 192;
const RING_RADIUS = 98;

/** The ring is as faint as Rehearsal's nearer trail bar. */
export const RING_OPACITY = TRAIL_A.alpha;
export const RING_WIDTH = 36;

// The ring runs clockwise from just past the cursor's tip round to its tail,
// where the cursor's cut ring hides the end. The gap ahead of the tip shows
// which way the cursor goes.
const RING_FROM_DEGREES = -158;
const RING_TO_DEGREES = 118;

function onRing(degrees: number): string {
  const angle = (degrees * Math.PI) / 180;
  return `${(RING_X + RING_RADIUS * Math.cos(angle)).toFixed(2)} ${(RING_Y + RING_RADIUS * Math.sin(angle)).toFixed(2)}`;
}

export const RING_PATH = `M${onRing(RING_FROM_DEGREES)} A${RING_RADIUS} ${RING_RADIUS} 0 1 1 ${onRing(RING_TO_DEGREES)}`;

// The cursor's centre of area, on its axis of symmetry. At the ring's lower
// left the way round points up and left, the way the cursor already points,
// so it keeps Rehearsal's pose and only moves and shrinks.
const CURSOR_CENTRE_X = 217;
const CURSOR_CENTRE_Y = 205;
const CURSOR_ON_RING_DEGREES = 135;
/** How far inside the ring's middle line the cursor's centre sits, so its tip stays on the ring. */
const CURSOR_INSET = 6;

export const CURSOR_SCALE = 0.66;

const cursorAngle = (CURSOR_ON_RING_DEGREES * Math.PI) / 180;
const cursorX = RING_X + (RING_RADIUS - CURSOR_INSET) * Math.cos(cursorAngle);
const cursorY = RING_Y + (RING_RADIUS - CURSOR_INSET) * Math.sin(cursorAngle);

export const CURSOR_TRANSFORM = `translate(${cursorX.toFixed(2)} ${cursorY.toFixed(2)}) scale(${CURSOR_SCALE}) translate(${-CURSOR_CENTRE_X} ${-CURSOR_CENTRE_Y})`;
