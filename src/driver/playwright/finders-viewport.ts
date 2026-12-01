import type { Schema } from '../../protocol/schema.ts'
import { s } from '../../protocol/schema.ts'

// Lane D2, `toBeInViewport`: what a person could see of an element, as Playwright's check reads it through an
// IntersectionObserver with no root, whose root is the top page's viewport. Each document on the way reads its own part
// in Playwright's own world (finders-states.ts): the element's box and the part of it its document shows, and, for each
// frame on the path, where the frame's document starts and the part of the frame its parent shows. Here, in Retest's own
// process, those parts are put together: the element's part is cut by every frame's, from the innermost frame up to the
// top page. A frame below the fold, or one whose part that holds the element is out of view, shows none of it.

/** A box in CSS pixels in one document's viewport. Edges that cross hold nothing. */
export type Edges = { left: number; top: number; right: number; bottom: number }

/** The one match's box and the part of it its own document shows, or null for an element laid out nowhere. */
export type InView = { box: Edges; shown: Edges } | null

/**
 * A frame on a look's path, as its parent's document reads it: where the frame's document starts in the parent's
 * viewport (`x`, `y`, the corner of the frame's content box), and the part of that content box the parent shows.
 */
export type FrameView = { x: number; y: number; shown: Edges }

const edgesSchema: Schema<Edges> = s.object({ left: s.number(), top: s.number(), right: s.number(), bottom: s.number() })

export const inViewSchema: Schema<InView> = s.nullable(s.object({ box: edgesSchema, shown: edgesSchema }))

export const frameViewSchema: Schema<FrameView> = s.object({ x: s.number(), y: s.number(), shown: edgesSchema })

/** The part of `edges` inside `window`; edges that cross when nothing is. */
export function within(edges: Edges, window: Edges): Edges {
  return { left: Math.max(edges.left, window.left), top: Math.max(edges.top, window.top), right: Math.min(edges.right, window.right), bottom: Math.min(edges.bottom, window.bottom) }
}

/**
 * The part of the innermost frame's viewport a person could see, in that frame's own coordinates, from the frames on a
 * path, outermost first; undefined for no frame, where the page's viewport alone cuts.
 *
 * @example frameWindow([{ x: 0, y: 1500, shown: { left: 0, top: 720, right: 300, bottom: 720 } }]) // edges that cross: below the fold
 */
export function frameWindow(views: readonly FrameView[]): Edges | undefined {
  let window: Edges | undefined
  for (const view of views) {
    const shown = window === undefined ? view.shown : within(view.shown, window)
    window = { left: shown.left - view.x, top: shown.top - view.y, right: shown.right - view.x, bottom: shown.bottom - view.y }
  }
  return window
}

/**
 * The part of the element a person could see, from 0 to 1: its own document's part, cut by `window` when it is in a
 * frame. An element laid out nowhere shows none of itself; one of no size shows all of itself when it is inside.
 *
 * @example inViewRatio({ box: { left: 0, top: 0, right: 10, bottom: 10 }, shown: { left: 0, top: 5, right: 10, bottom: 10 } }, undefined) // 0.5
 */
export function inViewRatio(inView: InView, window: Edges | undefined): number {
  if (inView === null) return 0
  const { box } = inView
  const shown = window === undefined ? inView.shown : within(inView.shown, window)
  const area = (box.right - box.left) * (box.bottom - box.top)
  if (area === 0) return shown.left <= shown.right && shown.top <= shown.bottom ? 1 : 0
  if (shown.right <= shown.left || shown.bottom <= shown.top) return 0
  return Math.min(1, ((shown.right - shown.left) * (shown.bottom - shown.top)) / area)
}
