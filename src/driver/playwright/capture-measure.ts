import type { DocumentFacts } from '../../browser/document-facts.ts'
import type { LayoutReading } from '../../browser/layout.ts'
import type { EmptyStep } from '../../protocol/locator.ts'
import type { Call } from './call.ts'
import type { Locator } from './library.ts'
import type { FinderScope, LocatedStep } from './locators.ts'
import { randomBytes, randomUUID } from 'node:crypto'
import { documentFactsSchema } from '../../browser/document-facts.ts'
import { layoutReadingSchema } from '../../browser/layout.ts'
import { layoutFunction } from '../../browser/page-scripts.ts'
import { parse, s } from '../../protocol/schema.ts'
import { orIn, ownPart, ownPartIn } from './joined-selector.ts'
import { loadPlaywright } from './library.ts'

// Lane B5's way of reading the page where its own scripts cannot fake it, for the layout checks and the clip of an
// element's picture. A finder registered with `contentScript: true` runs in Playwright's utility world on all three
// engines, apart from the page's own world (probe A1, route 1), so a page that replaces `getBoundingClientRect`,
// `getComputedStyle` or `querySelectorAll` changes nothing it reads. One read is one Playwright query, run in one task
// in the page: the finder starts the read, each located element is handed to it by chaining the finder after the
// recipe's own Playwright locator, and the finder measures with Retest's own layout function, the one the old Chromium
// driver runs in its isolated world, so its numbers are today's. The answer comes back as the text of an element the
// finder made and never put in the document, which no page script can reach.

// The finder's name, made once per process, so no page can name it.
const engineName = `retest-measure-${randomBytes(8).toString('hex')}`

/** The name of the measure's selector engine in this process. */
export const measureEngineName: string = engineName

// The finder's source. Its state lives in its closure, one per document and world; a read is keyed by an id, since
// Playwright may run one query more than once, and a repeat answers with the first answer.
const engineSource = String.raw`(() => {
  const readLayout = (${layoutFunction})
  const reads = new Map()
  const decode = (body) => JSON.parse(atob(body.replace(/-/g, '+').replace(/_/g, '/')))
  const forgetOld = () => {
    while (reads.size > 16) reads.delete(reads.keys().next().value)
  }
  const viewport = () => {
    const visual = globalThis.visualViewport
    return { scale: globalThis.devicePixelRatio, left: visual ? visual.pageLeft : globalThis.scrollX, top: visual ? visual.pageTop : globalThis.scrollY }
  }
  const measure = (read, request) => {
    const elements = []
    const queries = []
    const starts = []
    for (const slot of request.targets) {
      const found = [...(read.marks.get(slot) ?? [])]
      starts.push({ from: elements.length, count: found.length })
      queries.push({ steps: [{ by: 'elements', from: elements.length, count: found.length }] })
      elements.push(...found)
    }
    // Lane D2: a look for toBeMisaligned measures each match on its own too, at most eachMost of each target, as one
    // more query each, in the same read.
    const each = []
    for (const { from, count } of request.each ? starts : []) {
      const own = []
      for (let at = 0; at < Math.min(count, request.eachMost); at++) {
        own.push(queries.length)
        queries.push({ steps: [{ by: 'elements', from: from + at, count: 1 }] })
      }
      each.push(own)
    }
    const counts = {}
    for (const [slot, found] of read.marks) counts[slot] = found.size
    let answer
    try {
      answer = { ...readLayout(request.words, request.limit, queries, ...elements), counts, viewport: viewport(), ...(request.each ? { each } : {}) }
    } catch (error) {
      answer = { error: String(error && error.message ? error.message : error) }
    }
    // Plain elements: a name of Retest's own could be defined by the page as a custom element, whose constructor runs.
    const holder = document.createElement('div')
    holder.textContent = JSON.stringify(answer)
    return holder
  }
  const run = (root, body) => {
    const request = decode(body)
    let read = reads.get(request.id)
    if (read === undefined) {
      read = { marks: new Map(), start: document.createElement('div'), answer: null }
      reads.set(request.id, read)
      forgetOld()
    }
    if (request.op === 'begin') return [read.start]
    if (request.op === 'mark') {
      if (read.answer === null) {
        const found = read.marks.get(request.slot) ?? new Set()
        if (root instanceof Element) found.add(root)
        read.marks.set(request.slot, found)
      }
      return []
    }
    if (read.answer === null) read.answer = measure(read, request)
    return [read.answer]
  }
  return { query: (root, body) => run(root, body)[0] ?? null, queryAll: (root, body) => run(root, body) }
})()`

let registering: Promise<void> | undefined

// Registers the finder once per process. Playwright gives a document the finders registered when its own world in that
// document is made, so one registered later is missing from every document a query reached before, as a document an
// action's guard read right after a click.
function registered(): Promise<void> {
  registering ??= loadPlaywright()
    .then((library) => library.selectors.register(engineName, { content: engineSource }, { contentScript: true }))
    .catch((error: unknown) => {
      registering = undefined
      throw error
    })
  return registering
}

/** Registers the layout measure's finder before any browser starts, so every document of every page has it. */
export function registerMeasureEngine(): Promise<void> {
  return registered()
}

/** One located recipe a read measures: its whole locator, and each of its steps, to say which step kept nothing. */
export type MeasuredTarget = { readonly locator: Locator; readonly steps: readonly LocatedStep[] }

/** The viewport a read saw: the device scale factor, and how far the visual viewport is scrolled into the document. */
export type ReadViewport = { readonly scale: number; readonly left: number; readonly top: number }

/**
 * What one read answered: the layout reading as Retest's layout function reads it, the page it read, the viewport, and
 * for each target with no match the first step that kept nothing. A read of each match gives, for each target, the
 * places in the reading's targets of its matches, each measured alone (`each`).
 */
export type MeasuredPage = {
  readonly reading: LayoutReading
  readonly page: DocumentFacts
  readonly viewport: ReadViewport
  readonly emptySteps: readonly (EmptyStep | undefined)[]
  readonly each?: readonly (readonly number[])[]
}

const answerSchema = s.union([
  s.object({
    reading: layoutReadingSchema,
    page: documentFactsSchema,
    counts: s.record(s.number({ integer: true, min: 0 })),
    viewport: s.object({ scale: s.number({ min: 0 }), left: s.number(), top: s.number() }),
    each: s.optional(s.array(s.array(s.number({ integer: true, min: 0 })))),
  }),
  s.object({ error: s.string() }),
])

/**
 * One part of the measure's selector: the measure's `id` and `request` as JSON in base64url, which holds no character
 * Playwright's splitter reads.
 *
 * @example measurePart('5f0c…', { op: 'begin' }) // 'retest-measure-3f9c…=eyJpZCI6…'
 */
export function measurePart(id: string, request: Record<string, unknown>): string {
  return ownPart(engineName, Buffer.from(JSON.stringify({ id, ...request })).toString('base64url'))
}

/**
 * Reads a document once in Playwright's utility world: the layout of each target and the document around it, as the
 * layout checks measure it, with `words` read when a check needs them and at most `limit` elements inside each target.
 * `scope` is the page, or the frame whose document the targets are in, which the targets' own steps start in too.
 * Sends no input and never waits for an element. Throws what Playwright throws, and an `Error` that names an answer
 * Retest's finder could not give.
 *
 * @example await measurePage(page, [{ locator, steps }], { words: false, limit: 200 }, call)
 */
export async function measurePage(scope: FinderScope<Locator>, targets: readonly MeasuredTarget[], options: { readonly words: boolean; readonly limit: number; readonly eachMost?: number }, call: Call): Promise<MeasuredPage> {
  await call.within(registered())
  const id = randomUUID()
  const part = (request: Record<string, unknown>): string => measurePart(id, request)
  let read = ownPartIn(scope, engineName, part({ op: 'begin' }))
  const slots: string[] = []
  targets.forEach((target, index) => {
    const slot = `t${index}`
    slots.push(slot)
    read = orIn(read, ownPartIn(target.locator, engineName, part({ op: 'mark', slot })))
    target.steps.forEach((step, place) => {
      read = orIn(read, ownPartIn(step.kept, engineName, part({ op: 'mark', slot: `t${index}s${place}kept` })))
      if (step.pick !== undefined) read = orIn(read, ownPartIn(step.matched, engineName, part({ op: 'mark', slot: `t${index}s${place}matched` })))
    })
  })
  const each = options.eachMost === undefined ? {} : { each: true, eachMost: options.eachMost }
  const measured = ownPartIn(read, engineName, part({ op: 'measure', targets: slots, words: options.words, limit: options.limit, ...each }))
  const text = await measured.textContent({ timeout: call.deadline.commandTimeoutMs })
  const answer = parse(answerSchema, text === null ? null : JSON.parse(text))
  if (!answer.ok) throw new Error(`Retest's layout look answered what Retest cannot read: ${answer.issues.map((issue) => `${issue.path} ${issue.message}`).join('; ')}`)
  if ('error' in answer.value) throw new Error(`Retest could not measure the page's layout: ${answer.value.error}`)
  const { reading, page: facts, counts, viewport, each: measuredEach } = answer.value
  const emptySteps = targets.map((target, index) => (reading.targets[index]?.count === 0 ? emptyStepOf(target.steps.length, index, counts) : undefined))
  return { reading, page: facts, viewport, emptySteps, ...(measuredEach === undefined ? {} : { each: measuredEach }) }
}

// The first step of a target that kept no element, and how many it matched before its pick; none when that is the last
// step and it matched nothing, which the count of none already says, as the old drivers' looks leave it out.
function emptyStepOf(steps: number, target: number, counts: Readonly<Record<string, number>>): EmptyStep | undefined {
  for (let place = 0; place < steps; place++) {
    if ((counts[`t${target}s${place}kept`] ?? 0) > 0) continue
    const matched = counts[`t${target}s${place}matched`] ?? 0
    return place === steps - 1 && matched === 0 ? undefined : { step: place, matched }
  }
  return undefined
}
