import type { FinderStep, InnerStep, LocatorDialect, LocatorRecipe, LocatorStep } from '../../src/protocol/locator.ts'
import type { LookFacts } from '../../src/protocol/look-facts.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { actionEngineName, actionPart } from '../../src/driver/playwright/actions-world.ts'
import { measureEngineName, measurePart } from '../../src/driver/playwright/capture-measure.ts'
import { Refusal } from '../../src/driver/playwright/errors.ts'
import { frameScope } from '../../src/driver/playwright/finders.ts'
import { answerPart, changesPart, collectPart, lookEngineName, markPart, notePasswordsPart, pinnedAnywherePart, pinPart, visiblePart } from '../../src/driver/playwright/finders-engine.ts'
import { guardEngineName, guardPart } from '../../src/driver/playwright/guard.ts'
import { checkSelector, orIn, ownPartIn } from '../../src/driver/playwright/joined-selector.ts'
import { locateIn } from '../../src/driver/playwright/locators.ts'
import { filesEngineName, filesPart } from '../../src/driver/playwright/page-events-files.ts'
import { fieldEngineName, fieldPart } from '../../src/driver/playwright/pictures-fields.ts'
import { maskEngineName, maskPart } from '../../src/driver/playwright/pictures-mask.ts'
import { pageReadingEngineName, pageReadingSelector } from '../../src/driver/playwright/runtime-page-text.ts'
import { frameLocator, locatorProblem, locatorSteps } from '../../src/protocol/locator.ts'
import { JoinedPage, parseSelector } from '../support/joined-locators.ts'

// Third review, finding 2, and its note on this lane's fuzz: whole selectors as the driver joins them. A generator with
// a fixed seed builds recipes of every step Retest has (finders with text and patterns of every flag set, the
// characters Playwright's splitter reads in every place a test's text can put them, test ids with an attribute, CSS and
// XPath steps between other steps, picks, filters with has, hasNot, hasText, hasNotText and visible, and(), or(), and
// frames before them), joins each as Playwright's client joins it (tests/support/joined-locators.ts), and asks
// Playwright's own `parseSelector`, from the release package.json pins, what it reads. It must read exactly the steps
// Retest built, each by the engine Retest meant, the steps of a locator a step holds read nested inside its part, and the
// driver's own check must have let it through. A mask's locator is a recipe built the same way, so it is among these.

const seed = 20261202
const chains = 3000

let state = seed
function next(): number {
  state = (state * 1103515245 + 12345) % 2147483648
  return state / 2147483648
}
function pick<T>(list: readonly T[]): T {
  const item = list[Math.floor(next() * list.length)]
  if (item === undefined) throw new Error('pick() takes a list with items')
  return item
}
const chance = (odds: number): boolean => next() < odds

const textPieces = ["Ada's", 'task', '"hi"', '`make`', '>>', '>', 'a >> b', 'Done', ' ', '\\', 'é😀', "it's", '"', "'", '`', '[x]', '/', '$']
const patternPieces = ["'", '"', '`', '>>', '>', 'Ada', ' ', '\\s+', "[\\'\"`]", '[>]', '\\x27', '^', '$', '(a|b)', '.*', '\\d', '/', '\\/']
const flagSets = ['', 'i', 'u', 'v', 'iu', 'iv', 's', 'm', 'su', 'imv', 'g', 'y', 'd', 'dgimsuy', 'dgimsvy']

function text(): string {
  let written = ''
  for (let count = 1 + Math.floor(next() * 4); count > 0; count -= 1) written += pick(textPieces)
  return written
}

function pattern(): { pattern: string; flags: string } | undefined {
  let source = ''
  for (let count = 1 + Math.floor(next() * 5); count > 0; count -= 1) source += pick(patternPieces)
  const flags = pick(flagSets)
  try {
    new RegExp(source, flags)
  } catch {
    return undefined
  }
  return { pattern: source, flags }
}

const textOrPattern = (): string | { pattern: string; flags: string } => (chance(0.5) ? text() : (pattern() ?? text()))

const cssSelectors = ['li', 'ul > li', '[title="a >> b"]', "[data-x='it\"s']", '.done', '#x', 'li:not(.a)', '[data-q="`"]', 'main li:first-child']
const xpaths = ['//li', '//li[@title="a >> b"]', "(//li)[2]", "//p[text()=\"it's\"]"]

function finder(): FinderStep {
  switch (pick(['testId', 'role', 'label', 'text', 'placeholder', 'altText', 'title', 'css', 'xpath'] as const)) {
    case 'testId':
      return { by: 'testId', value: textOrPattern(), ...(chance(0.4) ? { attribute: 'data-test' } : {}) }
    case 'role': {
      const name = chance(0.7) ? textOrPattern() : undefined
      return { by: 'role', role: pick(['listitem', 'button', 'heading'] as const), ...(name === undefined ? {} : { name }), ...(typeof name === 'string' && chance(0.3) ? { exact: false } : {}), ...(chance(0.2) ? { description: text() } : {}), ...(chance(0.2) ? { level: 2 } : {}) }
    }
    case 'css':
      return { by: 'css', selector: pick(cssSelectors) }
    case 'xpath':
      return { by: 'xpath', selector: pick(xpaths) }
    default: {
      const by = pick(['label', 'text', 'placeholder', 'altText', 'title'] as const)
      const value = textOrPattern()
      return { by, text: value, ...(typeof value === 'string' && chance(0.3) ? { exact: false } : {}) }
    }
  }
}

function withPick<S extends LocatorStep>(step: S): S {
  return chance(0.25) ? { ...step, pick: pick(['first', 'last', 0, 1, -1] as const) } : step
}

function inner(): InnerStep[] {
  const steps: InnerStep[] = [withPick(finder())]
  if (chance(0.3)) steps.push(withPick(finder()))
  if (chance(0.2)) steps.push({ by: 'filter', hasText: textOrPattern() })
  return steps
}

function otherStep(): LocatorStep {
  switch (pick(['finder', 'finder', 'pick', 'filter', 'filter', 'and', 'or'] as const)) {
    case 'pick':
      return { by: 'pick', pick: pick(['first', 'last', 0, 2, -1] as const) }
    case 'filter': {
      const step: LocatorStep = { by: 'filter' }
      if (chance(0.5)) step.hasText = textOrPattern()
      if (chance(0.3)) step.hasNotText = textOrPattern()
      if (chance(0.3)) step.has = inner()
      if (chance(0.2)) step.hasNot = inner()
      if (chance(0.25) || Object.keys(step).length === 1) step.visible = chance(0.5)
      return withPick(step)
    }
    case 'and':
      return withPick({ by: 'and', locator: inner() })
    case 'or':
      return withPick({ by: 'or', locator: inner() })
    default:
      return withPick(finder())
  }
}

function recipe(): LocatorRecipe {
  const steps: LocatorStep[] = [withPick(finder())]
  for (let count = Math.floor(next() * 4); count > 0; count -= 1) steps.push(otherStep())
  const last = steps.at(-1)
  if (last === undefined) throw new Error('a recipe has a step')
  const within = steps.slice(0, -1)
  const frames = chance(0.25) ? Array.from({ length: 1 + Math.floor(next() * 2) }, () => withPick(finder())) : []
  const dialect: LocatorDialect | undefined = chance(0.1) ? 'playwright' : undefined
  return { ...last, ...(within.length === 0 ? {} : { within }), ...(frames.length === 0 ? {} : { frame: frames }), ...(dialect === undefined ? {} : { dialect }) }
}

// The parts Retest means each step to be read as, in the order Playwright's client joins them, each named by its engine,
// and a part that holds a locator (has, hasNot, and, or) with the parts of that locator after it in brackets, as
// Playwright's parser reads them nested. A pick step's one part is its pick. A label matched whole or by a pattern under
// Retest's rules also finds a control inside its own label, as an `or` of Retest's own (`byLabel` in finders.ts) built
// in the scope the label looks in: its locators repeat the steps before the label from the document, as Playwright's
// `or` and `and` do, less the frames they share with the selector around them, which Playwright's parser leaves out.
function labelBranch(before: readonly string[]): string {
  const role = [...before, 'internal:role'].join(', ')
  const named = [...before, 'internal:role', `internal:or(${role})`, `internal:or(${role})`].join(', ')
  return `internal:or(${[...before, 'internal:label', `internal:and(${named})`].join(', ')})`
}

// A chain of steps from the document or the frame it starts in, each step's parts after those of the steps before it.
function meantChain(steps: readonly LocatorStep[], dialect: LocatorDialect | undefined): string[] {
  const parts: string[] = []
  for (const step of steps) parts.push(...meantParts(step, dialect, [...parts]))
  return parts
}

function meantParts(step: LocatorStep, dialect: LocatorDialect | undefined, before: readonly string[]): string[] {
  const joinsText = (value: unknown): boolean => value !== undefined && !(dialect === 'playwright' && value === '')
  const held = (steps: readonly InnerStep[]): string => meantChain(steps, dialect).join(', ')
  const own = ((): string[] => {
    switch (step.by) {
      case 'testId':
        return ['internal:testid']
      case 'role':
        return ['internal:role']
      case 'label':
        return dialect === 'playwright' || (typeof step.text === 'string' && step.exact === false) ? ['internal:label'] : ['internal:label', labelBranch(before)]
      case 'text':
        return ['internal:text']
      case 'placeholder':
      case 'altText':
      case 'title':
        return ['internal:attr']
      case 'css':
        return ['css']
      case 'xpath':
        return ['xpath']
      case 'pick':
        return []
      case 'and':
        return [`internal:and(${held(step.locator)})`]
      case 'or':
        return [`internal:or(${held(step.locator)})`]
      case 'filter':
        return [
          ...(joinsText(step.hasText) ? ['internal:has-text'] : []),
          ...(joinsText(step.hasNotText) ? ['internal:has-not-text'] : []),
          ...(step.has === undefined ? [] : [`internal:has(${held(step.has)})`]),
          ...(step.hasNot === undefined ? [] : [`internal:has-not(${held(step.hasNot)})`]),
          ...(step.visible === undefined ? [] : [lookEngineName]),
        ]
    }
  })()
  return [...own, ...(step.pick === undefined ? [] : ['nth'])]
}

function meantFrames(built: LocatorRecipe): string[] {
  return (built.frame ?? []).flatMap((frame) => [...meantChain(locatorSteps(frameLocator(frame, built)), built.dialect), 'internal:control'])
}

function meant(built: LocatorRecipe): string[] {
  return [...meantFrames(built), ...meantChain(locatorSteps(built), built.dialect)]
}

// What Playwright's parser read: each part by its engine, and a nested locator's parts in brackets after it. Playwright
// leaves out of a nested locator the frames it shares with the selector around it.
function readParts(parsed: unknown): string[] {
  const parts: unknown = typeof parsed === 'object' && parsed !== null && 'parts' in parsed ? parsed.parts : undefined
  if (!Array.isArray(parts)) return []
  return parts.map((part: unknown) => {
    if (typeof part !== 'object' || part === null || !('name' in part)) return ''
    const body: unknown = 'body' in part ? part.body : undefined
    const nested = typeof body === 'object' && body !== null && !Array.isArray(body) && 'parsed' in body ? body.parsed : undefined
    return nested === undefined ? String(part.name) : `${String(part.name)}(${readParts(nested).join(', ')})`
  })
}

// The steps of a recipe in every place a step can sit: its frames, its own chain, and the locators its steps hold.
function everyStep(steps: readonly LocatorStep[]): LocatorStep[] {
  return steps.flatMap((step) => {
    const inner = step.by === 'filter' ? [...(step.has ?? []), ...(step.hasNot ?? [])] : step.by === 'and' || step.by === 'or' ? step.locator : []
    return [step, ...everyStep(inner)]
  })
}

// A CSS step with a step joined before it or after it, in the recipe's own chain or a locator a step holds.
function cssJoined(built: LocatorRecipe): boolean {
  const chains = [locatorSteps(built), ...everyStep(locatorSteps(built)).flatMap((step) => (step.by === 'filter' ? [step.has ?? [], step.hasNot ?? []] : step.by === 'and' || step.by === 'or' ? [step.locator] : []))]
  return chains.some((steps) => steps.length > 1 && steps.some((step) => step.by === 'css'))
}

// Text Retest turns into a pattern under its own rules: a placeholder, alt text or title, and a filter's text.
function spacedText(built: LocatorRecipe): boolean {
  if (built.dialect === 'playwright') return false
  const steps = everyStep([...(built.frame ?? []).flatMap((frame) => locatorSteps(frameLocator(frame, built))), ...locatorSteps(built)])
  return steps.some((step) => ((step.by === 'placeholder' || step.by === 'altText' || step.by === 'title') && typeof step.text === 'string') || (step.by === 'filter' && (typeof step.hasText === 'string' || typeof step.hasNotText === 'string')))
}

test(`every chain Retest joins is read by Playwright 1.65.1 as exactly the steps Retest built (${chains} chains, seed ${seed})`, (t) => {
  const page = new JoinedPage()
  const wrong: string[] = []
  let built = 0
  let refused = 0
  let withPattern = 0
  let withCss = 0
  let withSpaced = 0
  for (let index = 0; index < chains; index += 1) {
    const chain = recipe()
    if (locatorProblem(chain) !== undefined) {
      refused += 1
      continue
    }
    if (JSON.stringify(chain).includes('"pattern"')) withPattern += 1
    if (cssJoined(chain)) withCss += 1
    if (spacedText(chain)) withSpaced += 1
    let selector: string
    try {
      const located = locateIn(page, chain)
      if (!located.ok) throw new Error(located.failure.message)
      selector = located.locator._selector
    } catch (error) {
      const said = error instanceof Refusal ? error.failureFor({ command: 'observe', timeoutMs: 0, inputSent: false }).message : error instanceof Error ? error.message : String(error)
      wrong.push(`${JSON.stringify(chain)}: the driver refused it: ${said}`)
      continue
    }
    built += 1
    let names: string[]
    try {
      names = readParts(parseSelector(selector))
    } catch (error) {
      wrong.push(`${selector}: Playwright cannot parse it: ${error instanceof Error ? error.message : String(error)}`)
      continue
    }
    const expected = meant(chain)
    if (JSON.stringify(names) !== JSON.stringify(expected)) wrong.push(`${selector}: Playwright reads ${names.join(', ')}; Retest built ${expected.join(', ')}`)
  }
  t.diagnostic(`${chains} chains: ${built} built and read, ${withPattern} with a pattern, ${withSpaced} with text Retest makes a pattern of, ${withCss} with a CSS step joined to others, ${refused} refused by the recipe's own check`)
  assert.deepEqual(wrong.slice(0, 10), [])
  assert.ok(built > chains / 2, `too few chains built: ${built}`)
  assert.ok(withPattern > chains / 4, `too few chains with a pattern: ${withPattern}`)
  assert.ok(withSpaced > chains / 4, `too few chains with text Retest makes a pattern of: ${withSpaced}`)
  assert.ok(withCss > chains / 10, `too few chains with a CSS step joined to others: ${withCss}`)
})

// The parts Retest writes that are no test's locator, each joined after a recipe's locator, or after the frame a recipe
// opens, as the driver joins them: the look's (finders-engine.ts), the action reads (actions-world.ts), the layout
// measure (capture-measure.ts), the guard's (guard.ts), the fields' (pictures-fields.ts), the masks'
// (pictures-mask.ts), the page reading (runtime-page-text.ts) and the files finder (page-events-files.ts), and each
// joined by `or` after a part of its own as the measure, the masks and the look join them. Where a part carries words of
// the test or the page (a select option's text, a reading's text, an id or a token), the generator writes them with every
// character Playwright's splitter reads. Playwright's own parser must read the recipe's steps, then that one part by its
// engine, its body whole, and the body must give back what was written into it.

const partsSeed = 20261203
const partChains = 1000

type OwnPart = { readonly name: string; readonly engine: string; readonly part: string; readonly sent: unknown; readonly read: (body: string) => unknown }

const fromBase64 = (body: string): unknown => JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))
const fromPercent = (body: string): unknown => JSON.parse(decodeURIComponent(body))
const asWritten = (body: string): unknown => body

function commandOf(body: string): unknown {
  const value = fromBase64(body)
  return typeof value === 'object' && value !== null && 'command' in value ? value.command : undefined
}

function factsOf(body: string): unknown {
  const [kind, request, groups, letters, facts] = body.split(':')
  return { head: [kind, request, groups, letters].join(':'), facts: facts === undefined ? undefined : fromBase64(facts) }
}

function ownParts(): OwnPart[] {
  const request = `r${Math.floor(next() * 1000)}`
  const key = `${Math.floor(next() * 4096).toString(16)}-${Math.floor(next() * 50)}`
  const facts: LookFacts = { attribute: text(), css: text() }
  const choices = [text(), text()]
  const queries = [{ text: text(), ignoreCase: chance(0.5) }, { text: text(), ignoreCase: false }]
  const command = { op: 'arm', action: 'fill', origins: [text()], texts: 2 }
  const measureId = text()
  const measured = { op: 'measure', targets: [text()], words: true, limit: 5 }
  const field = { op: 'watch', token: text() }
  const mask = { id: text(), op: 'mark' }
  const asked = 1 + Math.floor(next() * 99)
  const shown = chance(0.5)
  const multiple = chance(0.5)
  return [
    { name: 'collectPart', engine: lookEngineName, part: collectPart(request, 1), sent: `c:${request}:1`, read: asWritten },
    { name: 'answerPart', engine: lookEngineName, part: answerPart(request, 2, { keyed: true, frameView: true, facts }), sent: { head: `a:${request}:2:kv`, facts }, read: factsOf },
    { name: 'visiblePart', engine: lookEngineName, part: visiblePart(shown), sent: `v:${shown ? 1 : 0}`, read: asWritten },
    { name: 'pinPart', engine: lookEngineName, part: pinPart(key), sent: `p:${key}`, read: asWritten },
    { name: 'pinnedAnywherePart', engine: lookEngineName, part: pinnedAnywherePart(key), sent: `q:${key}`, read: asWritten },
    { name: 'markPart', engine: lookEngineName, part: markPart, sent: 'm', read: asWritten },
    { name: 'notePasswordsPart', engine: lookEngineName, part: notePasswordsPart, sent: 'w', read: asWritten },
    { name: 'changesPart', engine: lookEngineName, part: changesPart, sent: 'n', read: asWritten },
    { name: 'actionPart select', engine: actionEngineName, part: actionPart({ read: 'select', choices, multiple, runs: true }), sent: { read: 'select', choices, multiple, runs: true }, read: fromPercent },
    { name: 'actionPart selection', engine: actionEngineName, part: actionPart({ read: 'selection', choices }), sent: { read: 'selection', choices }, read: fromPercent },
    { name: 'actionPart label', engine: actionEngineName, part: actionPart({ find: 'label' }), sent: { find: 'label' }, read: fromPercent },
    { name: 'measurePart', engine: measureEngineName, part: measurePart(measureId, measured), sent: { id: measureId, ...measured }, read: fromBase64 },
    { name: 'guardPart', engine: guardEngineName, part: guardPart(command), sent: command, read: commandOf },
    { name: 'fieldPart', engine: fieldEngineName, part: fieldPart(field), sent: field, read: fromBase64 },
    { name: 'maskPart', engine: maskEngineName, part: maskPart(mask), sent: mask, read: fromBase64 },
    { name: 'pageReadingSelector', engine: pageReadingEngineName, part: pageReadingSelector(queries), sent: { queries }, read: fromPercent },
    { name: 'filesPart', engine: filesEngineName, part: filesPart('read', asked), sent: `read:${asked}`, read: asWritten },
  ]
}

// The body Playwright's parser read in the last part of `selector`.
function lastBody(selector: string): unknown {
  const parsed = parseSelector(selector)
  const parts: unknown = typeof parsed === 'object' && parsed !== null && 'parts' in parsed ? parsed.parts : undefined
  const last: unknown = Array.isArray(parts) ? parts.at(-1) : undefined
  return typeof last === 'object' && last !== null && 'body' in last ? last.body : undefined
}

test(`every part Retest writes of its own is read by Playwright 1.65.1 after every chain as that one part, its body whole (${partChains} chains, seed ${partsSeed})`, (t) => {
  state = partsSeed
  const page = new JoinedPage()
  const wrong: string[] = []
  let joins = 0
  for (let index = 0; index < partChains; index += 1) {
    const chain = recipe()
    if (locatorProblem(chain) !== undefined) continue
    const located = locateIn(page, chain)
    const framed = frameScope(page, chain)
    if (!located.ok || !framed.ok) {
      wrong.push(`${JSON.stringify(chain)}: the driver did not build it`)
      continue
    }
    for (const own of ownParts()) {
      const body = own.part.slice(own.engine.length + 1)
      const holds = (selector: string, names: readonly string[], where: string): void => {
        const read = readParts(parseSelector(selector))
        if (JSON.stringify(read) !== JSON.stringify(names)) wrong.push(`${own.name} ${where}: Playwright reads ${read.join(', ')}; Retest built ${names.join(', ')}`)
        else if (lastBody(selector) !== body && names.at(-1) === own.engine) wrong.push(`${own.name} ${where}: Playwright reads the body ${String(lastBody(selector))}; Retest wrote ${body}`)
      }
      try {
        if (JSON.stringify(own.read(body)) !== JSON.stringify(own.sent)) wrong.push(`${own.name}: its body gives back ${JSON.stringify(own.read(body))}, not ${JSON.stringify(own.sent)}`)
        checkSelector(own.part, [own.engine])
        holds(own.part, [own.engine], 'alone')
        holds(ownPartIn(located.locator, own.engine, own.part)._selector, [...meant(chain), own.engine], `after ${JSON.stringify(chain)}`)
        holds(ownPartIn(framed.scope, own.engine, own.part)._selector, [...meantFrames(chain), own.engine], `in the document of ${JSON.stringify(chain)}`)
        const joined = orIn(ownPartIn(page, own.engine, own.part), ownPartIn(located.locator, own.engine, own.part))._selector
        holds(joined, [own.engine, `internal:or(${[...meant(chain), own.engine].join(', ')})`], `or after ${JSON.stringify(chain)}`)
        joins += 4
      } catch (error) {
        const said = error instanceof Refusal ? error.failureFor({ command: 'observe', timeoutMs: 0, inputSent: false }).message : error instanceof Error ? error.message : String(error)
        wrong.push(`${own.name} after ${JSON.stringify(chain)}: the driver refused it: ${said}`)
      }
    }
  }
  assert.deepEqual(wrong.slice(0, 10), [])
  t.diagnostic(`${partChains} chains: ${joins} joins of Retest's own parts read back`)
  assert.ok(joins > partChains * 17 * 2, `too few joins: ${joins}`)
})
