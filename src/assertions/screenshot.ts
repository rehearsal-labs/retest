import type { LocatorRecipe } from '../protocol/locator.ts'
import type { PictureOptions, ScreenshotCheckRecord } from '../protocol/screenshot.ts'
import { formatValue } from '../api/format-value.ts'
import { rawAccessHas } from '../protocol/raw-access.ts'
import { isMaskColor, maskColorRefusal, maskLimit, maskLimitRefusal, screenshotNameRefusal, thresholdRefusal } from '../protocol/screenshot.ts'
import { maxTimeout } from '../protocol/timeouts.ts'

/** A screenshot check as the test called it: its record, and its own `timeout`, when it gave one. */
export type ScreenshotCall = { record: ScreenshotCheckRecord; timeoutMs?: number }

/**
 * Why `toHaveScreenshot` cannot take what the test passed: `misuse`, a value or an option it never takes, or
 * `leftOut`, one of Playwright's options Retest leaves out on purpose, which raw Playwright access has.
 */
export type ScreenshotCallProblem = { kind: 'misuse' | 'leftOut'; message: string; option?: string }

/**
 * How a mask's locator is read: its recipe, or the sentence that says why it cannot mask, such as a value that is not a
 * locator or a locator of another page.
 */
export type MaskReader = (value: unknown) => LocatorRecipe | string

const optionNames = ['threshold', 'maxDiffPixels', 'maxDiffPixelRatio', 'timeout', 'mask', 'maskColor', 'animations', 'caret', 'scale']

// Playwright's options Retest leaves out (phase D, V13), each with what raw Playwright access has in its place.
const leftOut: Readonly<Record<string, string>> = {
  fullPage: 'page.screenshot({ fullPage })',
  clip: 'page.screenshot({ clip })',
  omitBackground: 'page.screenshot({ omitBackground })',
  stylePath: 'page.screenshot({ style })',
  signal: 'page.screenshot({ signal })',
}

/**
 * Reads what a test passed `toHaveScreenshot`: the baseline's name, with a `.png` it ends in left off, and the options,
 * each mask's locator read by `readMask`. Answers with the problem for anything else, which the caller throws: a misuse
 * as `usage`, an option Retest leaves out as `unsupported`.
 *
 * @example readScreenshotCall('dashboard.png', { maxDiffPixels: 50 }, readMask) // { record: { matcher: 'toHaveScreenshot', name: 'dashboard', maxDiffPixels: 50 } }
 */
export function readScreenshotCall(name: unknown, options: unknown, readMask: MaskReader): ScreenshotCall | ScreenshotCallProblem {
  const misuse = (message: string): ScreenshotCallProblem => ({ kind: 'misuse', message })
  if (typeof name !== 'string') return misuse(`toHaveScreenshot() takes the name of its baseline, such as 'dashboard', received ${formatValue(name)}.`)
  const named = name.endsWith('.png') ? name.slice(0, -'.png'.length) : name
  const refused = screenshotNameRefusal(named)
  if (refused !== undefined) return misuse(name === named ? refused : `${refused} A .png at the end of ${formatValue(name)} is left off.`)
  if (options === undefined) return { record: { matcher: 'toHaveScreenshot', name: named } }
  const shape = `toHaveScreenshot() takes options such as { maxDiffPixels: 50 }, received ${formatValue(options)}.`
  if (typeof options !== 'object' || options === null || Array.isArray(options)) return misuse(shape)
  const given = Object.entries(options).filter(([, value]) => value !== undefined)
  const rare = given.find(([key]) => Object.hasOwn(leftOut, key))
  if (rare !== undefined) return { kind: 'leftOut', option: rare[0], message: `toHaveScreenshot({ ${rare[0]} }) is not in Retest. ${rawAccessHas(leftOut[rare[0]] ?? rare[0])}` }
  if (given.some(([key]) => !optionNames.includes(key))) return misuse(`${shape} Its options are ${optionNames.slice(0, -1).join(', ')} and ${optionNames.at(-1)}.`)
  const read = (key: string): unknown => given.find(([option]) => option === key)?.[1]
  const threshold = read('threshold')
  const maxDiffPixels = read('maxDiffPixels')
  const maxDiffPixelRatio = read('maxDiffPixelRatio')
  const timeout = read('timeout')
  if (threshold !== undefined && !isFraction(threshold)) return misuse(thresholdRefusal(formatValue(threshold)))
  if (maxDiffPixels !== undefined && !isCount(maxDiffPixels)) return misuse(`The maxDiffPixels option of toHaveScreenshot() is a whole number of pixels from 0, received ${formatValue(maxDiffPixels)}.`)
  if (maxDiffPixelRatio !== undefined && !isFraction(maxDiffPixelRatio)) return misuse(`The maxDiffPixelRatio option of toHaveScreenshot() is a part of the pixels from 0 to 1, received ${formatValue(maxDiffPixelRatio)}.`)
  if (timeout !== undefined && !(isCount(timeout) && timeout >= 1 && timeout <= maxTimeout)) return misuse(`The timeout option of toHaveScreenshot() must be a whole number of milliseconds from 1 to ${maxTimeout}, received ${formatValue(timeout)}.`)
  const picture = readPictureOptions(read, readMask)
  if (typeof picture === 'string') return misuse(picture)
  const record: ScreenshotCheckRecord = {
    matcher: 'toHaveScreenshot',
    name: named,
    ...(threshold === undefined ? {} : { threshold }),
    ...(maxDiffPixels === undefined ? {} : { maxDiffPixels }),
    ...(maxDiffPixelRatio === undefined ? {} : { maxDiffPixelRatio }),
    ...picture,
  }
  return timeout === undefined ? { record } : { record, timeoutMs: timeout }
}

// The options that say how the picture is taken (C-060, C-061), or the sentence for the first one Retest cannot take.
function readPictureOptions(read: (key: string) => unknown, readMask: MaskReader): PictureOptions | string {
  const options: PictureOptions = {}
  const mask = read('mask')
  if (mask !== undefined) {
    if (!Array.isArray(mask)) return `The mask option of toHaveScreenshot() is a list of locators, such as [page.getByTestId('clock')], received ${formatValue(mask)}.`
    if (mask.length > maskLimit) return maskLimitRefusal(mask.length)
    const recipes: LocatorRecipe[] = []
    for (const value of mask) {
      const recipe = readMask(value)
      if (typeof recipe === 'string') return recipe
      recipes.push(recipe)
    }
    options.mask = recipes
  }
  const maskColor = read('maskColor')
  if (maskColor !== undefined) {
    if (typeof maskColor !== 'string' || !isMaskColor(maskColor)) return maskColorRefusal(formatValue(maskColor))
    options.maskColor = maskColor
  }
  const animations = choiceOf('animations', read('animations'), ['disabled', 'allow'])
  if (typeof animations === 'object') return animations.problem
  if (animations !== undefined) options.animations = animations
  const caret = choiceOf('caret', read('caret'), ['hide', 'initial'])
  if (typeof caret === 'object') return caret.problem
  if (caret !== undefined) options.caret = caret
  const scale = choiceOf('scale', read('scale'), ['css', 'device'])
  if (typeof scale === 'object') return scale.problem
  if (scale !== undefined) options.scale = scale
  return options
}

// One of an option's two words, nothing when the test left it out, or the sentence for anything else.
function choiceOf<const Word extends string>(key: string, value: unknown, allowed: readonly [Word, Word]): Word | undefined | { problem: string } {
  if (value === undefined) return undefined
  const found = allowed.find((word) => word === value)
  return found ?? { problem: `The ${key} option of toHaveScreenshot() is '${allowed[0]}' or '${allowed[1]}', received ${formatValue(value)}.` }
}

function isFraction(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}
