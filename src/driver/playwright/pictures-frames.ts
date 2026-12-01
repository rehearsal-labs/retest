import type { LayoutBox } from '../../protocol/layout.ts'
import type { Call } from './call.ts'
import type { ElementHandle, Locator } from './library.ts'
import { DeadlineReached } from './call.ts'

// Lane G5, C-037: an element inside a frame, measured for a picture by Playwright's own reads. The page's own scripts
// reach none of them: whether the element is visible is read in Playwright's utility world of its frame, and its box,
// and the box of each frame it lies in, come from the browser's own layout, in the top page's coordinates, through
// Playwright's protocol. They work in a frame of another site as in one of the page's own, so a frame of another site is
// pictured like any frame. A frame's box is the frame element's whole box, its border included: an element is pictured
// only when its box lies inside every frame it is in, and inside the top viewport.

/** Where an element inside frames is: its box, and the box of each frame it lies in, innermost first, in the top page's coordinates. */
export type FramedPlace = { readonly box: LayoutBox; readonly frames: readonly LayoutBox[] }

/**
 * The place of the element `locator` finds now, or `gone` when it left meanwhile, or `hidden` when it, or a frame it is
 * in, has no box: it is not shown. Sends no input, and waits for no element beyond the call's time.
 */
export async function placedElement(locator: Locator, call: Call): Promise<FramedPlace | 'gone' | 'hidden'> {
  let handle: ElementHandle
  try {
    handle = await call.within(locator.elementHandle({ timeout: call.deadline.commandTimeoutMs }))
  } catch (error) {
    if (error instanceof DeadlineReached || call.signal?.aborted === true) throw error
    return 'gone'
  }
  try {
    if (!(await call.within(handle.isVisible()))) return 'hidden'
    const box = await call.within(handle.boundingBox())
    if (box === null) return 'hidden'
    const frames: LayoutBox[] = []
    for (let frame = await call.within(handle.ownerFrame()); frame !== null && frame.parentFrame() !== null; frame = frame.parentFrame()) {
      const element = await call.within(frame.frameElement())
      try {
        const frameBox = await call.within(element.boundingBox())
        if (frameBox === null) return 'hidden'
        frames.push(boxOf(frameBox))
      } finally {
        await element.dispose().catch(() => undefined)
      }
    }
    return { box: boxOf(box), frames }
  } finally {
    await handle.dispose().catch(() => undefined)
  }
}

/**
 * Whether `box` lies inside `region`, a thousandth of a pixel of rounding forgiven.
 *
 * @example within({ left: 1, top: 1, right: 5, bottom: 5 }, { left: 0, top: 0, right: 10, bottom: 10 }) // true
 */
export function within(box: LayoutBox, region: LayoutBox): boolean {
  return box.left >= region.left - 1e-3 && box.top >= region.top - 1e-3 && box.right <= region.right + 1e-3 && box.bottom <= region.bottom + 1e-3
}

/**
 * The part of `box` inside every one of `regions`, or undefined when none of it is.
 *
 * @example clippedTo({ left: 0, top: 0, right: 10, bottom: 10 }, [{ left: 5, top: 5, right: 20, bottom: 20 }]) // { left: 5, top: 5, right: 10, bottom: 10 }
 */
export function clippedTo(box: LayoutBox, regions: readonly LayoutBox[]): LayoutBox | undefined {
  const clipped = regions.reduce((part, region) => ({ left: Math.max(part.left, region.left), top: Math.max(part.top, region.top), right: Math.min(part.right, region.right), bottom: Math.min(part.bottom, region.bottom) }), box)
  return clipped.right > clipped.left && clipped.bottom > clipped.top ? clipped : undefined
}

function boxOf(box: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }): LayoutBox {
  return { left: box.x, top: box.y, right: box.x + box.width, bottom: box.y + box.height }
}
