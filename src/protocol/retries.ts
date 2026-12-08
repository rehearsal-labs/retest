import { describeValue } from './schema.ts'

/** The most retries a run takes. */
export const maxRetries = 100

/**
 * Why a number of retries is not a whole number from 0 to 100, or undefined when it is one.
 *
 * @example retriesProblem(1.5) // 'expected a whole number from 0 to 100, received 1.5'
 */
export function retriesProblem(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= maxRetries) return undefined
  return `expected a whole number from 0 to ${maxRetries}, received ${describeValue(value)}`
}
