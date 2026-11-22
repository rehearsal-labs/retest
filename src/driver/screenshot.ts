import type { Failure } from '../protocol/failures.ts'
import type { LayoutBox } from '../protocol/layout.ts'
import type { LocatorRecipe } from '../protocol/locator.ts'
import type { PageFacts } from '../protocol/page-facts.ts'
import type { PictureOptions, ScreenshotTarget } from '../protocol/screenshot.ts'

// What a screenshot comparison asks a page for, and what it gets back.

/**
 * What a screenshot comparison asks a page for: a picture of its viewport, or of the one element `locator` finds, taken
 * as `PictureOptions` say (lane D7).
 */
export type PictureRequest = { readonly locator?: LocatorRecipe } & Readonly<PictureOptions>

/**
 * A picture for a screenshot comparison: the PNG, the device scale factor it was taken at when the page told it, and,
 * for an element, the box it was clipped to, in CSS pixels from the viewport's top left corner. Or no picture, and
 * why, in `target`: the locator found no element, several, or one that is not shown or runs past the viewport. Or the
 * failure that kept the page from answering. `page` is the page it looked at, when the look read it.
 */
export type TakenPicture =
  | { readonly ok: true; readonly png: Uint8Array; readonly scale?: number; readonly clip?: LayoutBox; readonly page?: PageFacts; readonly scrolled?: true }
  | { readonly ok: true; readonly target: ScreenshotTarget; readonly page?: PageFacts }
  | { readonly ok: false; readonly failure: Failure }
