import type { Failure } from './failures.ts'
import { s, type Schema } from './schema.ts'

/**
 * A point of the page's viewport, in CSS pixels from its top left corner: where a press at a point goes, and where a
 * pointer action that passed sent the pointer, as the browser's input takes it.
 */
export type ViewportPoint = { x: number; y: number }

export const viewportPointSchema: Schema<ViewportPoint> = s.object({ x: s.number(), y: s.number() })

/**
 * What a press at a point is refused for, as `usage`, before the page is asked: a coordinate that is not a finite
 * number, or one below 0. Whether the point is inside the viewport only the page can say.
 *
 * @example clickPointProblem({ x: -1, y: 20 })?.message // 'A click at a point takes x and y in CSS pixels of the viewport, each a finite number of at least 0, received (-1, 20).'
 */
export function clickPointProblem(point: ViewportPoint): Failure | undefined {
  const fits = (value: number): boolean => Number.isFinite(value) && value >= 0
  if (fits(point.x) && fits(point.y)) return undefined
  return {
    class: 'usage',
    message: `A click at a point takes x and y in CSS pixels of the viewport, each a finite number of at least 0, received ${describePoint(point)}.`,
    details: { inputSent: false },
  }
}

/**
 * A point as messages name it.
 *
 * @example describePoint({ x: 120, y: 48.5 }) // '(120, 48.5)'
 */
export function describePoint({ x, y }: ViewportPoint): string {
  return `(${String(x)}, ${String(y)})`
}
