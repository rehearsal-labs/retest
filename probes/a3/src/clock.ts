import { setTimeout as wait } from 'node:timers/promises'

/** Milliseconds since the epoch on this process's monotonic clock, the way the probe pages compute theirs. */
export function epochNow(): number {
  return performance.timeOrigin + performance.now()
}

/** Whole microseconds since `zero`, a reading of `performance.now()`: the shape of Retest's run clock. */
export function microsecondsSince(zero: number): () => number {
  return () => Math.round((performance.now() - zero) * 1000)
}

export function delay(milliseconds: number): Promise<void> {
  return wait(milliseconds)
}

/** Runs `work` and gives up on it after `milliseconds`, so one stuck section never keeps the others from their results. */
export async function within<T>(milliseconds: number, label: string, work: () => Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} did not finish within ${milliseconds} ms`)), milliseconds)
  })
  try {
    return await Promise.race([work(), late])
  } finally {
    clearTimeout(timer)
  }
}
