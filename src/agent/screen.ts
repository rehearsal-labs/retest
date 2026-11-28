import { emulationSchema } from '../protocol/emulation.ts'
import { parse } from '../protocol/schema.ts'

// The screen an agent session emulates, read one way wherever it is given: as the session opens, and as it changes on a
// page that is open.

/**
 * Everything wrong with a screen to emulate, each as `emulation…: why`, read as a config reads one: the shape of the
 * emulation schema, a pixel ratio above 0, and a user agent with text in it. Empty when nothing is wrong.
 *
 * @example emulationProblems({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 0, touch: true, isMobile: true }) // ['emulation.deviceScaleFactor: expected a number above 0, received 0']
 */
export function emulationProblems(emulation: unknown): string[] {
  const parsed = parse(emulationSchema, emulation)
  if (!parsed.ok) return [`emulation: ${parsed.issues.map((issue) => `${issue.path} ${issue.message}`).join('; ')}`]
  const { deviceScaleFactor, userAgent } = parsed.value
  return [
    ...(deviceScaleFactor > 0 ? [] : [`emulation.deviceScaleFactor: expected a number above 0, received ${deviceScaleFactor}`]),
    ...(userAgent === undefined || userAgent.trim() !== '' ? [] : ['emulation.userAgent: expected a user agent, received an empty one']),
  ]
}
