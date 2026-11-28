import type { Failure } from './failures.ts'
import { failure } from './failures.ts'
import { parse, s } from './schema.ts'

/**
 * How a frame of the page is encoded: `format`, `jpeg` unless `png` is asked; `quality`, a whole number from 0 to 100,
 * for a JPEG, the browser's own when left out; and `maxWidth`, the most pixels wide a frame may be, the page's
 * proportions kept, as wide as the page when left out. A frame is never made wider than the page shows it.
 */
export type FrameOptions = { readonly format?: 'png' | 'jpeg'; readonly quality?: number; readonly maxWidth?: number }

/** The answer of `frameOptionsProblem`: the options a driver takes, none when none were asked for, or why not. */
export type FrameOptionsReading = { readonly ok: true; readonly options?: FrameOptions } | { readonly ok: false; readonly failure: Failure }

const frameOptionsSchema = s.object({
  format: s.optional(s.enum(['png', 'jpeg'])),
  quality: s.optional(s.number({ integer: true, min: 0 })),
  maxWidth: s.optional(s.number({ integer: true, min: 1 })),
})

// The best quality a JPEG can be asked for, as Chrome takes it.
const bestQuality = 100

/**
 * Frame options as a driver takes them, read once for the live frame source and the single frame alike, so the two
 * never disagree: undefined when none were asked for, or the `usage` failure that says why they cannot be. A quality
 * above 100 or not whole is refused, and so is a quality with a PNG, which takes none.
 *
 * @example frameOptionsProblem({ format: 'png', quality: 50 }) // { ok: false, failure: { class: 'usage', message: "A frame's quality is a JPEG's; a PNG takes none." } }
 */
export function frameOptionsProblem(options: unknown): FrameOptionsReading {
  const parsed = parse(frameOptionsSchema, options)
  if (!parsed.ok) return { ok: false, failure: failure('usage', `Frame options are { format?, quality?, maxWidth? }: ${parsed.issues.map((issue) => `${issue.path} ${issue.message}`).join('; ')}.`) }
  const { format, quality, maxWidth } = parsed.value
  if (quality !== undefined && quality > bestQuality) return { ok: false, failure: failure('usage', `A frame's quality is a whole number from 0 to ${bestQuality}, received ${quality}.`) }
  if (quality !== undefined && format === 'png') return { ok: false, failure: failure('usage', "A frame's quality is a JPEG's; a PNG takes none.") }
  if (format === undefined && quality === undefined && maxWidth === undefined) return { ok: true }
  return { ok: true, options: { ...(format === undefined ? {} : { format }), ...(quality === undefined ? {} : { quality }), ...(maxWidth === undefined ? {} : { maxWidth }) } }
}
