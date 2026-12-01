import type { Failure } from '../../protocol/failures.ts'
import type { LayoutBox } from '../../protocol/layout.ts'
import type { LocatorRecipe } from '../../protocol/locator.ts'
import type { Call } from './call.ts'
import type { Locator } from './library.ts'
import type { PageSession } from './session.ts'
import { randomBytes, randomUUID } from 'node:crypto'
import { describeLocator } from '../../protocol/locator.ts'
import { rawAccessHas } from '../../protocol/raw-access.ts'
import { parse, s } from '../../protocol/schema.ts'
import { maskRgb } from '../../protocol/screenshot.ts'
import { readPng, writePng } from '../../shared/png.ts'
import { loadPlaywright } from './library.ts'
import { locate } from './locators.ts'

// Lane D7, C-061: `toHaveScreenshot`'s `mask`. Retest paints the masks itself, in its own process, on the picture's
// pixels once Playwright has handed them over, at the boxes of the masked elements as Playwright's utility world reads
// them. With animations stopped for the picture, they are stopped first, as Playwright's own `animations: 'disabled'`
// stops them (finite ones finished, endless ones cancelled and played again after), so the boxes are read on the page
// the picture shows (review finding 4). Playwright's own `mask` option draws an overlay element into the page's document, which the page's own styles
// and scripts can reach and change; here nothing the page does after the read changes what is painted, and the page's
// scripts cannot change the read itself, since they cannot reach that world (probe A1). Each masked locator may match
// any number of elements, each painted over, as Playwright masks them; an element of no size paints nothing. A mask
// inside a frame is refused by name.

// The finder's name, made once per process, so no page can name it.
const engineName = `retest-mask-${randomBytes(8).toString('hex')}`

// The finder's source: a read is begun, each masked locator's elements are marked into it, and the read answers every
// marked element's box, from the viewport's top left corner, as the utility world's own `getBoundingClientRect` gives it.
const engineSource = String.raw`(() => {
  const rect = Element.prototype.getBoundingClientRect
  const reads = new Map()
  const stopped = new Map()
  // As Playwright stops them for a picture: a finite animation is finished, an endless one cancelled, to play again after.
  const freeze = (id) => {
    const cancelled = []
    for (const animation of document.getAnimations()) {
      if (!animation.effect || animation.playbackRate === 0) continue
      const end = animation.effect.getComputedTiming().endTime
      try {
        if (Number.isFinite(end)) animation.finish()
        else {
          animation.cancel()
          cancelled.push(animation)
        }
      } catch {}
    }
    stopped.set(id, cancelled)
  }
  const thaw = (id) => {
    for (const animation of stopped.get(id) ?? []) {
      try { animation.play() } catch {}
    }
    stopped.delete(id)
  }
  const decode = (body) => JSON.parse(atob(body.replace(/-/g, '+').replace(/_/g, '/')))
  const forgetOld = () => {
    while (reads.size > 16) reads.delete(reads.keys().next().value)
  }
  const answer = (value) => {
    const holder = document.createElement('div')
    holder.textContent = JSON.stringify(value)
    return holder
  }
  const run = (root, body) => {
    const request = decode(body)
    let read = reads.get(request.id)
    if (read === undefined) {
      read = { marked: new Set(), start: document.createElement('div'), answer: null }
      reads.set(request.id, read)
      forgetOld()
    }
    if (request.op === 'freeze') {
      freeze(request.id)
      return [read.start]
    }
    if (request.op === 'thaw') {
      thaw(request.id)
      return [read.start]
    }
    if (request.op === 'begin') return [read.start]
    if (request.op === 'mark') {
      if (read.answer === null && root instanceof Element) read.marked.add(root)
      return []
    }
    if (read.answer === null) {
      const boxes = [...read.marked].map((element) => rect.call(element)).filter((box) => box.width > 0 && box.height > 0)
      read.answer = answer(boxes.map((box) => ({ left: box.left, top: box.top, right: box.right, bottom: box.bottom })))
    }
    return [read.answer]
  }
  return { query: (root, body) => run(root, body)[0] ?? null, queryAll: (root, body) => run(root, body) }
})()`

let registering: Promise<void> | undefined

/** Registers the mask's finder before any browser starts, so every document of every page has it. */
export function registerMaskFinder(): Promise<void> {
  registering ??= loadPlaywright()
    .then((library) => library.selectors.register(engineName, { content: engineSource }, { contentScript: true }))
    .catch((error: unknown) => {
      registering = undefined
      throw error
    })
  return registering
}

const boxesSchema = s.array(s.object({ left: s.number(), top: s.number(), right: s.number(), bottom: s.number() }))

/** The boxes a picture's masks cover, in CSS pixels from the viewport's top left corner, or why there are none. */
export type MaskBoxes = { readonly ok: true; readonly boxes: readonly LayoutBox[] } | { readonly ok: false; readonly failure: Failure }

/** A picture with the boxes of its masks, read on the page the picture shows, or why there is none. */
export type MaskedPicture = { readonly ok: true; readonly png: Uint8Array; readonly boxes: readonly LayoutBox[] } | { readonly ok: false; readonly failure: Failure }

/**
 * Runs `work` with the page's animations stopped, when `still`: stopped first as Playwright's `animations: 'disabled'`
 * stops them, finite ones finished and endless ones cancelled, then `work`, then the endless ones played again, whatever
 * `work` did. What `work` measures and the picture it takes then show one page: an element's clip and its masks' boxes
 * read before Playwright's own pass, which finds nothing left to stop (review finding 4).
 */
export async function stilled<T>(session: PageSession, still: boolean, call: Call, work: () => Promise<T>): Promise<T> {
  if (!still) return work()
  await call.within(registerMaskFinder())
  const id = randomUUID()
  await call.within(session.page.locator(maskSelector({ id, op: 'freeze' })).textContent({ timeout: call.deadline.commandTimeoutMs }))
  try {
    return await work()
  } finally {
    await session.page.locator(maskSelector({ id, op: 'thaw' })).textContent({ timeout: 1000 }).catch(() => undefined)
  }
}

/** Reads the boxes of a picture's masks, then takes the picture with `take`; without masks, the picture alone. */
export async function maskedPicture(session: PageSession, masks: readonly LocatorRecipe[] | undefined, call: Call, take: () => Promise<Uint8Array>): Promise<MaskedPicture> {
  if (masks === undefined || masks.length === 0) return { ok: true, png: await take(), boxes: [] }
  const boxes = await maskBoxes(session, masks, call)
  return boxes.ok ? { ok: true, png: await take(), boxes: boxes.boxes } : boxes
}

function maskSelector(request: Record<string, unknown>): string {
  return `${engineName}=${Buffer.from(JSON.stringify(request)).toString('base64url')}`
}

/**
 * Reads the box of every element each of `masks` finds, in one query of Playwright's utility world. Sends no input and
 * waits for no element: a locator that finds nothing masks nothing, as in Playwright. A mask inside a frame is refused.
 */
export async function maskBoxes(session: PageSession, masks: readonly LocatorRecipe[] | undefined, call: Call): Promise<MaskBoxes> {
  if (masks === undefined || masks.length === 0) return { ok: true, boxes: [] }
  const framed = masks.find((mask) => mask.frame !== undefined && mask.frame.length > 0)
  if (framed !== undefined) {
    const message = `toHaveScreenshot() cannot mask ${describeLocator(framed)}, which is inside a frame: Retest masks elements of the page itself. ${rawAccessHas('page.screenshot() with a mask inside a frame')}`
    return { ok: false, failure: { class: 'unsupported', message, details: { capability: 'maskedPicture', inputSent: false } } }
  }
  const located: Locator[] = []
  for (const mask of masks) {
    const found = locate(session.page, mask)
    if (!found.ok) return found
    located.push(found.locator)
  }
  await call.within(registerMaskFinder())
  const id = randomUUID()
  const selector = (request: Record<string, unknown>): string => maskSelector({ id, ...request })
  let read = session.page.locator(selector({ op: 'begin' }))
  for (const locator of located) read = read.or(locator.locator(selector({ op: 'mark' })))
  const text = await call.within(read.locator(selector({ op: 'boxes' })).textContent({ timeout: call.deadline.commandTimeoutMs }))
  const boxes = parse(boxesSchema, text === null ? null : JSON.parse(text))
  if (!boxes.ok) throw new Error(`Retest's read of a picture's masks answered what Retest cannot read: ${boxes.issues.map((issue) => `${issue.path} ${issue.message}`).join('; ')}`)
  return { ok: true, boxes: boxes.value }
}

/**
 * Paints each box over a PNG of the area `origin` covers, in CSS pixels from the viewport's top left corner: the picture's
 * pixels for each CSS pixel are read from its width. A box is widened to whole pixels, so no edge of a masked element
 * shows. Answers the PNG as it was when there is nothing to paint.
 *
 * @example paintMasks(png, [{ left: 10, top: 10, right: 50, bottom: 30 }], { left: 0, top: 0, right: 320, bottom: 240 }, '#ff00ff')
 */
export function paintMasks(png: Uint8Array, boxes: readonly LayoutBox[], origin: LayoutBox, color: string): Uint8Array {
  if (boxes.length === 0) return png
  const picture = readPng(png)
  const ratio = picture.width / Math.max(1, origin.right - origin.left)
  const [red, green, blue] = maskRgb(color)
  const data = Uint8Array.from(picture.data)
  for (const box of boxes) {
    const left = Math.max(0, Math.floor((box.left - origin.left) * ratio))
    const top = Math.max(0, Math.floor((box.top - origin.top) * ratio))
    const right = Math.min(picture.width, Math.ceil((box.right - origin.left) * ratio))
    const bottom = Math.min(picture.height, Math.ceil((box.bottom - origin.top) * ratio))
    for (let y = top; y < bottom; y++) {
      for (let x = left; x < right; x++) {
        const at = (y * picture.width + x) * 4
        data[at] = red
        data[at + 1] = green
        data[at + 2] = blue
        data[at + 3] = 255
      }
    }
  }
  return writePng({ width: picture.width, height: picture.height, data })
}
