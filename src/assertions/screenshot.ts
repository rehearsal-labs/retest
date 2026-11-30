import type { ScreenshotCheckRecord } from '../protocol/screenshot.ts'
import { formatValue } from '../api/format-value.ts'
import { screenshotNameRefusal, thresholdRefusal } from '../protocol/screenshot.ts'
import { maxTimeout } from '../protocol/timeouts.ts'

/** A screenshot check as the test called it: its record, and its own `timeout`, when it gave one. */
export type ScreenshotCall = { record: ScreenshotCheckRecord; timeoutMs?: number }

const optionNames = ['threshold', 'maxDiffPixels', 'maxDiffPixelRatio', 'timeout']

/**
 * Reads what a test passed `toHaveScreenshot`: the baseline's name, with a `.png` it ends in left off, and the options.
 * Answers with a sentence for anything else, which the caller throws as misuse.
 *
 * @example readScreenshotCall('dashboard.png', { maxDiffPixels: 50 }) // { record: { matcher: 'toHaveScreenshot', name: 'dashboard', maxDiffPixels: 50 } }
 */
export function readScreenshotCall(name: unknown, options: unknown): ScreenshotCall | string {
  if (typeof name !== 'string') return `toHaveScreenshot() takes the name of its baseline, such as 'dashboard', received ${formatValue(name)}.`
  const named = name.endsWith('.png') ? name.slice(0, -'.png'.length) : name
  const refused = screenshotNameRefusal(named)
  if (refused !== undefined) return name === named ? refused : `${refused} A .png at the end of ${formatValue(name)} is left off.`
  if (options === undefined) return { record: { matcher: 'toHaveScreenshot', name: named } }
  const shape = `toHaveScreenshot() takes options such as { maxDiffPixels: 50 }, received ${formatValue(options)}.`
  if (typeof options !== 'object' || options === null || Array.isArray(options)) return shape
  const given = Object.entries(options).filter(([, value]) => value !== undefined)
  if (given.some(([key]) => !optionNames.includes(key))) return `${shape} Its options are threshold, maxDiffPixels, maxDiffPixelRatio and timeout.`
  const read = (key: string): unknown => given.find(([option]) => option === key)?.[1]
  const threshold = read('threshold')
  const maxDiffPixels = read('maxDiffPixels')
  const maxDiffPixelRatio = read('maxDiffPixelRatio')
  const timeout = read('timeout')
  if (threshold !== undefined && !isFraction(threshold)) return thresholdRefusal(formatValue(threshold))
  if (maxDiffPixels !== undefined && !isCount(maxDiffPixels)) return `The maxDiffPixels option of toHaveScreenshot() is a whole number of pixels from 0, received ${formatValue(maxDiffPixels)}.`
  if (maxDiffPixelRatio !== undefined && !isFraction(maxDiffPixelRatio)) return `The maxDiffPixelRatio option of toHaveScreenshot() is a part of the pixels from 0 to 1, received ${formatValue(maxDiffPixelRatio)}.`
  if (timeout !== undefined && !(isCount(timeout) && timeout >= 1 && timeout <= maxTimeout)) return `The timeout option of toHaveScreenshot() must be a whole number of milliseconds from 1 to ${maxTimeout}, received ${formatValue(timeout)}.`
  const record: ScreenshotCheckRecord = {
    matcher: 'toHaveScreenshot',
    name: named,
    ...(threshold === undefined ? {} : { threshold }),
    ...(maxDiffPixels === undefined ? {} : { maxDiffPixels }),
    ...(maxDiffPixelRatio === undefined ? {} : { maxDiffPixelRatio }),
  }
  return timeout === undefined ? { record } : { record, timeoutMs: timeout }
}

function isFraction(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}
