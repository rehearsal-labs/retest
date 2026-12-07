import type { Shard } from '../protocol/events.ts'
import type { Variant } from '../protocol/variant.ts'
import type { Selection } from './contract.ts'
import type { Focus } from './focus.ts'
import type { Plan, PlannedTest } from './plan.ts'
import { createHash } from 'node:crypto'
import { variantKey } from '../protocol/variant.ts'
import { testSelected, variantSelected } from './selection.ts'

/** One run of a test: the target each of its apps uses. */
export type Attempt = { test: PlannedTest; targets: Variant; repeat?: number }

/** Attempts that run one after another in one process for their file. */
export type Visit = { file: string; attempts: Attempt[] }

/**
 * The visits in order, how many attempts the selection chose, before setups were added, and the chosen attempts of
 * skipped tests, which no visit runs.
 */
export type Schedule = { visits: Visit[]; selected: number; skipped: Attempt[] }

type Placed = Attempt & { position: readonly number[] }

/**
 * Orders the selected attempts, and the setups they need, into visits. Setups come first, each before the
 * setups that start from its state, once per target; then the rest, file by file in the order given, each
 * test's runs together. Consecutive attempts in one file share a visit. A borrowed file's setups run only for
 * the attempts that need them. `variants` false leaves milestone 1's attempts without a variant, so `lastFailed`
 * matches them by test id. With a `focus`, only the tests it keeps are chosen. A skipped test's attempts are chosen
 * but left out of the visits, and need no setup.
 *
 * @example scheduleRun(plan, { grep: 'saves' }, true).visits
 */
export function scheduleRun(plan: Plan, selection: Selection, variants: boolean, focus?: Focus, repeatEach = 1): Schedule {
  const repeats = Number.isInteger(repeatEach) && repeatEach > 1 ? repeatEach : 1
  const chosen = plan.files.flatMap((file, fileIndex) => {
    if (!file.ok || file.borrowed === true) return []
    return file.tests.flatMap((test, testIndex) => {
      if (!testSelected(test, selection) || focus?.keeps(test) === false) return []
      const count = test.registered.setup === true ? 1 : repeats
      return test.variants.flatMap((targets, variantIndex) => {
        if (!variantSelected(test.testId, variants ? targets : undefined, selection)) return []
        return Array.from({ length: count }, (_, index) => ({ test, targets, ...(count > 1 ? { repeat: index + 1 } : {}), position: [fileIndex, testIndex, variantIndex, index] }))
      })
    })
  })
  const setups = new Map<string, Placed>()
  const need = (attempt: Placed): void => {
    for (const setup of neededSetups(attempt, plan)) {
      const key = attemptKey(setup)
      if (setups.has(key)) continue
      const known = chosen.find((each) => attemptKey(each) === key) ?? setup
      setups.set(key, known)
      need(known)
    }
  }
  const skipped = chosen.filter((attempt) => attempt.test.registered.skip === true)
  const running = chosen.filter((attempt) => attempt.test.registered.skip !== true)
  for (const attempt of running) {
    if (attempt.test.registered.setup === true) setups.set(attemptKey(attempt), attempt)
    need(attempt)
  }
  const rest = running.filter((attempt) => attempt.test.registered.setup !== true)
  const visits = intoVisits([...inDependencyOrder([...setups.values()], plan), ...rest])
  return { visits, selected: chosen.length, skipped: skipped.map(({ test, targets, repeat }) => ({ test, targets, ...(repeat === undefined ? {} : { repeat }) })) }
}

export function shardFiles(files: readonly string[], shard: Shard): string[] {
  const sorted = [...files].sort()
  const base = Math.floor(sorted.length / shard.total)
  const extra = sorted.length % shard.total
  const start = (shard.current - 1) * base + Math.min(shard.current - 1, extra)
  return sorted.slice(start, start + base + (shard.current <= extra ? 1 : 0))
}

export function shardPlan(plan: Plan, owned: ReadonlySet<string>, selection: Selection, variants: boolean, focus?: Focus, repeatEach = 1): { plan: Plan; schedule: Schedule } {
  const candidate: Plan = { files: plan.files.map((file) => (file.ok && !owned.has(file.file) ? { ...file, borrowed: true as const } : file)), setups: plan.setups }
  const schedule = scheduleRun(candidate, selection, variants, focus, repeatEach)
  const used = new Set(schedule.visits.flatMap((visit) => visit.attempts).map((attempt) => attempt.test.testId))
  const files = candidate.files.flatMap((file) => (owned.has(file.file) ? [file] : file.ok ? [{ ...file, tests: file.tests.filter((test) => test.registered.setup === true && used.has(test.testId)) }].filter((f) => f.tests.length > 0) : []))
  return { plan: { files, setups: plan.setups }, schedule }
}

export function selectionFingerprint(plan: Plan, schedule: Schedule, options: { total: number; strict: boolean; repeatEach?: number | undefined }): string {
  const attempts = [...schedule.visits.flatMap((visit) => visit.attempts), ...schedule.skipped].map(attemptKey).sort()
  const files = plan.files.flatMap((file) => (file.ok && file.borrowed === true ? [] : [file.ok ? file.file : `!${file.file}`])).sort()
  return createHash('sha256').update(JSON.stringify({ total: options.total, strict: options.strict, repeatEach: options.repeatEach ?? 1, files, attempts })).digest('hex')
}

export function parseCount(value: string | number, label: string, least: number = 1, most: number = Number.MAX_SAFE_INTEGER): number | string {
  const count = typeof value === 'string' ? (/^\d+$/.test(value) ? Number(value) : Number.NaN) : value
  if (Number.isInteger(count) && count >= least && count <= most) return count
  return `${label} takes a whole number from ${least}${most === Number.MAX_SAFE_INTEGER ? '' : ` to ${most}`}, not ${value}.`
}

export function checkShard(value: string | Shard, label = 'shard'): Shard | string {
  const match = typeof value === 'string' ? /^(\d+)\/(\d+)$/.exec(value) : null
  const shard = typeof value === 'string' ? { current: Number(match?.[1]), total: Number(match?.[2]) } : value
  if (!Number.isInteger(shard.current) || !Number.isInteger(shard.total) || shard.current < 1 || shard.total < 1) return `${label} takes <share>/<shares> from 1, such as 1/3, not ${typeof value === 'string' ? value : `${shard.current}/${shard.total}`}.`
  return shard.current > shard.total ? `${label} share ${shard.current} is greater than ${shard.total} shares.` : shard
}

export function shardRepeatProblems(shard: Shard | undefined, repeatEach: number | undefined): string[] {
  return [shard === undefined ? undefined : checkShard(shard, 'shard'), repeatEach === undefined ? undefined : parseCount(repeatEach, 'repeatEach')].filter((item): item is string => typeof item === 'string')
}

/**
 * The visits in two phases. The setups come first, in one lane for each target, whose visits run one after another.
 * Then the tests.
 */
export type Phases = { setups: Visit[][]; tests: Visit[] }

/**
 * Splits the visits into the setup phase and the test phase. A setup starts only from states saved on its own target,
 * so each target's setups form a lane that needs no other. A file's tests on their first targets are one visit, on their
 * second targets the next, and so on: the workers can run a file's targets side by side. A test's repeats on one target
 * stay in that target's visit, in order.
 *
 * @example phasesOf(scheduleRun(plan, {}, true).visits).tests.length
 */
export function phasesOf(visits: readonly Visit[]): Phases {
  const lanes = new Map<string, Visit[]>()
  const tests: Visit[] = []
  for (const { file, attempts } of visits) {
    for (const own of attempts.filter((attempt) => attempt.test.registered.setup === true)) {
      const key = variantKey(own.targets)
      const lane = lanes.get(key) ?? []
      const last = lane.at(-1)
      if (last?.file === file) last.attempts.push(own)
      else lanes.set(key, [...lane, { file, attempts: [own] }])
    }
    tests.push(...byRun(attempts.filter((attempt) => attempt.test.registered.setup !== true)).map((own) => ({ file, attempts: own })))
  }
  return { setups: [...lanes.values()], tests }
}

// Each test's runs on its first target, then on its second, and so on, each in the order the attempts came, so a
// test's repeats on one target stay together.
function byRun(attempts: readonly Attempt[]): Attempt[][] {
  const runs: Attempt[][] = []
  const targets = new Map<string, string[]>()
  for (const attempt of attempts) {
    const seen = targets.get(attempt.test.testId) ?? []
    const key = variantKey(attempt.targets)
    const known = seen.includes(key) ? seen : [...seen, key]
    targets.set(attempt.test.testId, known)
    const run = known.indexOf(key)
    runs[run] = [...(runs[run] ?? []), attempt]
  }
  return runs
}

/** An attempt's identity in a run: its test id and its variant's key. */
export function attemptKey({ test, targets, repeat }: Attempt): string {
  return `${test.testId}\n${variantKey(targets)}${repeat === undefined ? '' : `\n${repeat}`}`
}

// A setup is needed once for each target its dependents use; a setup that failed its file's checks is not.
function neededSetups({ test, targets }: Attempt, plan: Plan): Placed[] {
  return [...test.states].flatMap(([app, state]) => {
    const setup = plan.setups.get(state)
    const target = targets[app]
    if (setup === undefined || !setup.usable || target === undefined) return []
    const setupTargets = { [app]: target }
    return [{ test: setup.test, targets: setupTargets, position: positionOf(setup.test, setupTargets, plan) }]
  })
}

// Each setup comes after the setups it starts from, and otherwise in file order, which keeps a file's setups together.
function inDependencyOrder(setups: readonly Placed[], plan: Plan): Placed[] {
  const ordered: Placed[] = []
  const done = new Set<string>()
  let remaining = [...setups].sort(byPosition)
  while (remaining.length > 0) {
    const ready = remaining.find((setup) => neededSetups(setup, plan).every((needed) => done.has(attemptKey(needed)))) ?? remaining[0]
    if (ready === undefined) break
    ordered.push(ready)
    done.add(attemptKey(ready))
    remaining = remaining.filter((setup) => setup !== ready)
  }
  return ordered
}

function positionOf(test: PlannedTest, targets: Variant, plan: Plan): number[] {
  const fileIndex = plan.files.findIndex((file) => file.file === test.file)
  const file = plan.files[fileIndex]
  const testIndex = file?.ok === true ? file.tests.indexOf(test) : -1
  const key = variantKey(targets)
  return [fileIndex, testIndex, test.variants.findIndex((variant) => variantKey(variant) === key)]
}

function byPosition(first: Placed, second: Placed): number {
  for (const [index, value] of first.position.entries()) {
    const difference = value - (second.position[index] ?? 0)
    if (difference !== 0) return difference
  }
  return 0
}

function intoVisits(attempts: readonly Placed[]): Visit[] {
  const visits: Visit[] = []
  for (const { test, targets, repeat } of attempts) {
    const attempt: Attempt = { test, targets, ...(repeat === undefined ? {} : { repeat }) }
    const last = visits.at(-1)
    if (last?.file === test.file) last.attempts.push(attempt)
    else visits.push({ file: test.file, attempts: [attempt] })
  }
  return visits
}
