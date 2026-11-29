/** A spread of measured values, rounded to a tenth. */
export type Spread = { count: number; min: number; p50: number; p95: number; max: number; mean: number }

const tenth = (value: number): number => Math.round(value * 10) / 10

export function spread(values: readonly number[]): Spread | undefined {
  const finite = values.filter((value) => Number.isFinite(value))
  if (finite.length === 0) return undefined
  const sorted = [...finite].sort((left, right) => left - right)
  const at = (fraction: number): number => sorted[Math.min(sorted.length - 1, Math.floor(fraction * (sorted.length - 1)))] ?? Number.NaN
  const sum = sorted.reduce((total, value) => total + value, 0)
  return { count: sorted.length, min: tenth(sorted[0] ?? Number.NaN), p50: tenth(at(0.5)), p95: tenth(at(0.95)), max: tenth(sorted.at(-1) ?? Number.NaN), mean: tenth(sum / sorted.length) }
}

export function median(values: readonly number[]): number | undefined {
  return spread(values)?.p50
}

/** How many times each value occurs, most frequent first. */
export function tally(values: readonly string[]): Record<string, number> {
  const counts = new Map<string, number>()
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1)
  return Object.fromEntries([...counts.entries()].sort((left, right) => right[1] - left[1]))
}
