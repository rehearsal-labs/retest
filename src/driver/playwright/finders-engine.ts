import type { LookFacts, ObservedFacts, WithheldFact } from '../../protocol/look-facts.ts'
import type { Schema } from '../../protocol/schema.ts'
import type { NearRequest } from '../../shared/near-match.ts'
import type { FrameView, InView } from './finders-viewport.ts'
import { randomBytes } from 'node:crypto'
import { observedItemLimit } from '../../protocol/commands.ts'
import { observedFactsSchema } from '../../protocol/look-facts.ts'
import { titleReadLimit } from '../../protocol/page-facts.ts'
import { parse, s } from '../../protocol/schema.ts'
import { passwordFieldsSource, readFactsSource } from './finders-reads-source.ts'
import { checkStatesSource } from './finders-states.ts'
import { frameViewSchema, inViewSchema } from './finders-viewport.ts'
import { ownPart } from './joined-selector.ts'
import { pinGoneText } from './pin-gone.ts'

// The look engine: one Playwright selector engine, registered with `contentScript`, so Playwright runs it in its own
// world in each document, the world no script of the page can reach on Chromium, Firefox or WebKit (probe A1). Every
// look of the driver goes through it, so nothing a page replaces in its own world, such as `document.querySelectorAll`
// or `Element.prototype.getBoundingClientRect`, changes what a look reports.
//
// A look is one selector, and Playwright evaluates a selector in one synchronous call, so a look is one task of the
// page. The recipe's own finders, Playwright's, run first; each element they keep reaches the engine as the root of a
// `collect` part, which notes it. Then an `answer` part, joined by Playwright's `or()` and evaluated from the document,
// reads every element noted for the same request, the page's address, its title and its change count, all in that same
// task, and returns one element made for the answer and kept out of the document, whose text is the answer. Retest reads
// that text with `textContent()`, which Playwright runs in its own world too. The answer element holds its text in a
// child, so Playwright's own record of the call never quotes it.
//
// The engine also keeps, per document, the keys a keyed look gives elements (element identity), and a count of the
// document's changes, which a look that waits for a change reads.

/**
 * The name the look engine is registered under, made once per process so no test's string and no page can guess it.
 * Only Retest's own selectors name it.
 */
export const lookEngineName: string = `retest-look-${randomBytes(8).toString('hex')}`

/** The selector that has a document's engine note its password fields, and finds nothing (R1, D143). */
export const notePasswordsPart: string = ownPart(lookEngineName, 'w')

/**
 * The selector of every field that is a password field now, or was one at any look of its document, as the look engine
 * remembers them (R1, D143): the door's tree reads it, so a field a "show password" button turned to text keeps its
 * value out of the tree as it does out of every look.
 */
export const passwordFieldsPart: string = ownPart(lookEngineName, 't')

/**
 * The selector of every field of the document Retest typed a secret into, while the page keeps it, as the look engine
 * remembers them (R1): the door's tree reads it, so such a field's value stays out of the tree whatever the page made
 * of the text, grouped or changed in case, as it stays out of every look.
 */
export const secretFieldsPart: string = ownPart(lookEngineName, 's')

/**
 * The engine's source, an expression Playwright evaluates once in its own world of each document. Retest's own limits
 * are written into it; nothing a test or a page gives ever is.
 */
export const lookEngineSource: string = String.raw`(() => {
  ${passwordFieldsSource}
  ${checkStatesSource}
  ${readFactsSource}
  const limit = ${observedItemLimit}
  const titleLimit = ${titleReadLimit}
  const skipped = ['script', 'style', 'template', 'noscript']
  const pending = new Map()
  const keys = new WeakMap()
  // Each key's element, held weakly, so the pin can tell an element the page removed from one it moved elsewhere.
  const keyed = new Map()
  // Each document's keys start with a token of their own, so a key read in an earlier document names nothing here. No
  // page can read a key, so the token needs only to differ from one document to the next.
  const token = Math.random().toString(36).slice(2, 10) + Date.now().toString(36)
  let keyCount = 0
  let changes = 0
  let watching = false
  // The document's changes, counted once per task however much changed in it, from the first look at the document on.
  const watch = () => {
    if (watching) return
    watching = true
    new MutationObserver(() => { changes += 1 }).observe(document, { subtree: true, childList: true, attributes: true, characterData: true })
  }
  const keyOf = (element) => {
    const kept = keys.get(element)
    if (kept !== undefined) return kept
    keyCount += 1
    const key = token + '-' + keyCount
    keys.set(element, key)
    keyed.set(key, new WeakRef(element))
    return key
  }
  const childrenOf = (node) => (node instanceof Element && node.shadowRoot ? [...node.childNodes, ...node.shadowRoot.childNodes] : [...node.childNodes])
  // An element's text is that of its text nodes, outside script, style, template and noscript, then its open shadow
  // root's.
  const textOf = (element) => {
    let text = ''
    for (const child of childrenOf(element)) {
      if (child.nodeType === Node.TEXT_NODE) text += child.data
      else if (child instanceof Element && !skipped.includes(child.localName)) text += textOf(child)
    }
    return text
  }
  // R1 (D143): an element's text as a record writes it: the text of a field Retest typed a secret into, and of anything
  // inside one, is [withheld] (finders-reads-source.ts).
  const withheldText = '[withheld]'
  const writtenTextOf = (element) => {
    if ((secretFields.has(element) && holdsTypedText(element)) || insideSecretText(element)) return withheldText
    let text = ''
    for (const child of childrenOf(element)) {
      if (child.nodeType === Node.TEXT_NODE) text += child.data
      else if (child instanceof Element && !skipped.includes(child.localName)) text += secretFields.has(child) && holdsTypedText(child) ? withheldText : writtenTextOf(child)
    }
    return text
  }
  // A port of computeBox, isElementVisible and isVisibleTextNode from Playwright's packages/injected/src/domUtils.ts,
  // release 1.65.1 (NOTICE). An element with display: contents has no box of its own, so it is visible when a child
  // element is, or a child's text has a box. One step is Retest's own: the children of its open shadow root count too,
  // so a web component whose host is display: contents reads visible while what its shadow root draws is on screen,
  // where Playwright reads only the light children. A closed shadow root cannot be read from outside the element, so a
  // host whose content is drawn only there reads hidden, as Playwright reads it.
  const styleShows = (element, style) => {
    if (typeof element.checkVisibility === 'function' && !element.checkVisibility()) return false
    return style.visibility === 'visible'
  }
  const textHasBox = (node) => {
    const range = node.ownerDocument.createRange()
    range.selectNode(node)
    const box = range.getBoundingClientRect()
    return box.width > 0 && box.height > 0
  }
  const isVisible = (element) => {
    const style = getComputedStyle(element)
    if (style.display === 'contents') {
      for (const child of childrenOf(element)) {
        if (child.nodeType === Node.ELEMENT_NODE && isVisible(child)) return true
        if (child.nodeType === Node.TEXT_NODE && textHasBox(child)) return true
      }
      return false
    }
    if (!styleShows(element, style)) return false
    const box = element.getBoundingClientRect()
    return box.width > 0 && box.height > 0
  }
  // An element as a failure names it: its tag, and its id, class and test id when it has them.
  const describe = (element) => {
    let text = '<' + element.localName
    for (const name of ['id', 'class', 'data-testid']) {
      const value = element.getAttribute(name)
      if (value !== null) text += ' ' + name + '="' + value + '"'
    }
    return text + '>'
  }
  const cut = (text) => {
    if (text.length <= titleLimit) return text
    const code = text.charCodeAt(titleLimit - 1)
    return text.slice(0, code >= 0xd800 && code <= 0xdbff ? titleLimit - 1 : titleLimit)
  }
  const roleTags = { button: 'button,input[type=button],input[type=submit],input[type=reset]', link: 'a[href]', heading: 'h1,h2,h3,h4,h5,h6', listitem: 'li', checkbox: 'input[type=checkbox]', radio: 'input[type=radio]', combobox: 'select', textbox: 'input,textarea' }
  const cleanNear = (value) => value.replace(/[\u200b\u00ad]/g, '').trim().replace(/\s+/g, ' ')
  const nearOf = (near) => {
    const roots = [document]
    for (let index = 0; index < roots.length; index += 1) for (const element of roots[index].querySelectorAll('*')) if (element.shadowRoot) roots.push(element.shadowRoot)
    const seen = new Set()
    const safe = (text, element) => !text || (element && typedFieldOf(element) !== undefined && holdsTypedValue(text, element)) ? '' : text
    if (near.attr) {
      for (const root of roots) for (const element of root.querySelectorAll('[' + near.attr + ']')) {
        const text = safe(cleanNear(element.getAttribute(near.attr) || ''), element)
        if (text && text.length <= 200 && seen.size < 100) seen.add(text)
      }
      return [...seen]
    }
    const sought = near.text ? cleanNear(near.text) : '', lower = sought.toLowerCase()
    let bestVisible, bestHidden
    const selector = near.by === 'label' ? 'label,[aria-label]' : near.by === 'role' ? '[role="' + near.role + '"]' + (roleTags[near.role] ? ',' + roleTags[near.role] : '') : '*'
    for (const root of roots) for (const element of root.querySelectorAll(selector)) {
      if (skipped.includes(element.localName) || (near.by === 'text' && (element.localName === 'html' || element.localName === 'body') && element.children.length > 0)) continue
      const raw = (near.by === 'text' ? '' : (element.getAttribute('aria-label') || '')) || (near.by === 'role' && element instanceof HTMLInputElement && (element.type === 'button' || element.type === 'submit' || element.type === 'reset') ? element.value : writtenTextOf(element))
      const text = safe(cleanNear(raw), element)
      if (!text || text.length > 500) continue
      if (sought && text.length > sought.length && (text.includes(sought) || text.toLowerCase().includes(lower))) {
        if (isVisible(element)) { if (bestVisible === undefined || text.length < bestVisible.length) bestVisible = text }
        else if (bestHidden === undefined || text.length < bestHidden.length) bestHidden = text
      }
      if ((near.by !== 'text' || element.children.length === 0) && text.length <= 80 && seen.size < 100) seen.add(text)
    }
    const best = bestVisible ?? bestHidden
    return best === undefined ? [...seen] : [best, ...[...seen].filter((item) => item !== best)]
  }
  // One group's matches as a look reads them: the first of them listed, and the one match's state when there is one.
  // The value and the enabled state are read as Playwright's checks read them (finders-states.ts), and the facts a check
  // or a read asked for in 'wanted' besides (finders-states.ts, finders-reads-source.ts).
  const readOf = (found, flags, wanted) => {
    // R1 (D143): every password field of the document, and every element this look found, is noted before anything is
    // read, so a field that was a password field at any look keeps its value out of every record.
    notePasswordFields()
    for (const element of found) isPasswordField(retarget(element))
    const hidden = flags.includes('h')
    const shown = (element) => !hidden && isVisible(element)
    const items = found.slice(0, limit).map((element) => ({ text: textOf(element), visible: shown(element) }))
    const read = { count: found.length, items, single: null }
    // R1 (D143): the text as every record writes it, with the text of each field Retest typed a secret into replaced by
    // [withheld], beside the text the parent judges.
    const secretText = anySecretText()
    if (secretText) {
      const shownItems = found.slice(0, limit).map(writtenTextOf)
      if (shownItems.some((text, index) => text !== items[index].text)) read.shownItems = shownItems
    }
    if (flags.includes('k')) read.keys = found.slice(0, limit).map(keyOf)
    // R1 (D143): the class attributes are withheld whole when one of a password field or a secret field holds its value.
    const classesWithheld = wanted.classes ? classesWithheldOf(found.slice(0, limit)) : undefined
    if (wanted.classes && classesWithheld === undefined) read.classes = found.slice(0, limit).map((element) => element.classList.toString())
    if (wanted.texts) read.facts = textsOf(found)
    if (classesWithheld !== undefined) read.facts = { ...read.facts, withheld: classesWithheld, holdsFieldValue: true }
    if (found.length === 0 && wanted.near) {
      const candidates = nearOf(wanted.near)
      if (candidates.length > 0) read.near = candidates
    }
    if (found.length !== 1) return read
    const element = found[0]
    read.single = { visible: shown(element), text: textOf(element), value: valueOf(element), checked: checkedOf(element), enabled: enabledOf(element) }
    const valueWithheld = valueWithheldOf(element)
    if (valueWithheld !== undefined) read.single.valueWithheld = valueWithheld
    if (secretText) {
      const shownText = writtenTextOf(element)
      if (shownText !== read.single.text) read.single.shownText = shownText
    }
    const facts = withholdTyped({ ...factsOf(element, wanted), ...readFactsOf(element, wanted) }, wanted, element)
    if (Object.keys(facts).length > 0) read.single.facts = facts
    if (wanted.viewport) read.single.inView = inViewOf(element)
    if (flags.includes('f')) {
      read.frame = { isFrame: element instanceof HTMLIFrameElement || element instanceof HTMLFrameElement, element: describe(element), visible: isVisible(element) }
      if (flags.includes('v')) read.frame.view = frameViewOf(element)
    }
    return read
  }
  const answerElement = (value) => {
    const holder = document.createElement('div')
    const text = document.createElement('b')
    text.textContent = JSON.stringify(value)
    holder.append(text)
    return holder
  }
  const facts = () => {
    const title = document.title
    const href = location.href
    return { href: cut(href), hrefLength: href.length, title: cut(title), titleLength: title.length, document: token, changes }
  }
  return {
    queryAll(root, body) {
      watch()
      const [kind, request, part, flags, asked] = body.split(':')
      if (kind === 'c') {
        let groups = pending.get(request)
        if (groups === undefined) {
          groups = new Map()
          pending.set(request, groups)
        }
        const group = groups.get(part) ?? []
        group.push(root)
        groups.set(part, group)
        return []
      }
      if (kind === 'a') {
        const groups = pending.get(request) ?? new Map()
        pending.delete(request)
        const reads = []
        const wanted = asked ? JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(asked.replace(/-/g, '+').replace(/_/g, '/')), (code) => code.charCodeAt(0)))) : {}
        for (let index = 0; index < Number(part); index += 1) reads.push(readOf(groups.get(String(index)) ?? [], flags ?? '', wanted))
        return [answerElement({ reads, page: facts() })]
      }
      if (kind === 'p') {
        if (keys.get(root) === request) return [root]
        // An element the page removed never comes back, so a wait for it fails at once rather than when its time runs out.
        const pinned = keyed.get(request)?.deref()
        if (pinned === undefined || !pinned.isConnected) throw new Error(${JSON.stringify(pinGoneText)})
        return []
      }
      // The pinned element wherever it now is in this document, while it is there.
      if (kind === 'q') {
        const pinned = keyed.get(request)?.deref()
        return pinned !== undefined && pinned.isConnected ? [pinned] : []
      }
      if (kind === 'm') {
        secretFields.add(root)
        return []
      }
      // A filter's visible: the element itself, when it is shown as a look reads it for toBeVisible, or hidden for v:0.
      if (kind === 'v') return root instanceof Element && isVisible(root) === (request === '1') ? [root] : []
      if (kind === 'n') return [answerElement({ reads: [], page: facts() })]
      // R1 (D143): this document notes its password fields, as a look does, for a look in another frame (finders.ts).
      if (kind === 'w') {
        notePasswordFields()
        return []
      }
      // The door's tree (tree.ts): every field under the root, open shadow roots included, that is a password field now
      // or was one at any look of this document (R1, D143), noting the document's password fields first, as every look does.
      if (kind === 't') {
        notePasswordFields()
        const fields = []
        const roots = typeof root.querySelectorAll === 'function' ? [root] : []
        for (let index = 0; index < roots.length; index += 1) {
          for (const field of roots[index].querySelectorAll('input')) if (isPasswordField(field)) fields.push(field)
          for (const element of roots[index].querySelectorAll('*')) if (element.shadowRoot) roots.push(element.shadowRoot)
        }
        return fields
      }
      // The door's tree (tree.ts): every field of this document Retest typed a secret into that the page still holds.
      if (kind === 's') return [...secretFields].filter((field) => field.isConnected)
      throw new Error('Retest asked its look engine for something it does not know')
    },
  }
})()`

/**
 * The facts of a frame's element a look checks: whether it holds a frame, the element as a failure names it, and whether
 * it is shown; and, for a check of what the viewport shows, where the frame's document starts and the part of the frame
 * its parent shows (lane D2).
 */
export type FrameFacts = { isFrame: boolean; element: string; visible: boolean; view?: FrameView }

/**
 * The one match's state, as a look reads it, and the facts a check or a read asked for of it; for `toBeInViewport`, its
 * box and the part of it its own document shows, which Retest cuts by the frames on the way (lane D2,
 * finders-viewport.ts). `valueWithheld` says the value is a password field's or a field's Retest typed a secret into,
 * which Retest judges and never writes down (R1); `shownText` is its text as a record writes it, when a field Retest
 * typed a secret into changed it.
 */
export type SingleFacts = { visible: boolean; text: string; value: string | null; checked: boolean | null; enabled: boolean; valueWithheld?: WithheldFact; shownText?: string; facts?: ObservedFacts; inView?: InView }

/**
 * One group's matches as the engine read them: how many, the first of them listed, the one match's state, each listed
 * element's key when the look keys them, a frame's element's facts when the look checks a frame, each listed element's
 * class attribute when a check asked for it, and every match's text when a read asked for it.
 */
export type EngineRead = {
  count: number
  items: { text: string; visible: boolean }[]
  /** R1 (D143): each listed element's text as a record writes it, when a field Retest typed a secret into changed one. */
  shownItems?: string[]
  single: SingleFacts | null
  keys?: string[]
  frame?: FrameFacts
  classes?: string[]
  facts?: ObservedFacts
  near?: string[]
}

/** The document an answer ran in, as it stood: its address and title, each cut at Retest's limit, their whole lengths, and its change count. */
export type AnswerPage = { href: string; hrefLength: number; title: string; titleLength: number; document: string; changes: number }

/** What one call of the engine answered: a read per group, and the document it ran in. */
export type EngineAnswer = { reads: EngineRead[]; page: AnswerPage }

const frameFactsSchema: Schema<FrameFacts> = s.object({ isFrame: s.boolean(), element: s.string(), visible: s.boolean(), view: s.optional(frameViewSchema) })

const readSchema: Schema<EngineRead> = s.object({
  count: s.number({ integer: true, min: 0 }),
  items: s.array(s.object({ text: s.string(), visible: s.boolean() })),
  single: s.nullable(
    s.object({
      visible: s.boolean(),
      text: s.string(),
      value: s.nullable(s.string()),
      checked: s.nullable(s.boolean()),
      enabled: s.boolean(),
      valueWithheld: s.optional(s.enum(['password', 'secret'])),
      shownText: s.optional(s.string()),
      facts: s.optional(observedFactsSchema),
      inView: s.optional(inViewSchema),
    }),
  ),
  shownItems: s.optional(s.array(s.string())),
  keys: s.optional(s.array(s.string())),
  frame: s.optional(frameFactsSchema),
  classes: s.optional(s.array(s.string())),
  facts: s.optional(observedFactsSchema),
  near: s.optional(s.array(s.string())),
})

const answerSchema: Schema<EngineAnswer> = s.object({
  reads: s.array(readSchema),
  page: s.object({
    href: s.string(),
    hrefLength: s.number({ integer: true, min: 0 }),
    title: s.string(),
    titleLength: s.number({ integer: true, min: 0 }),
    document: s.string(),
    changes: s.number({ integer: true, min: 0 }),
  }),
})

/**
 * What an answer reads besides each group: whether a look keys its elements, sees a hidden frame, or checks a frame, and
 * then whether it reads what of the frame its parent shows (`frameView`), and the facts a check (lane D2) or a read
 * (lane D6) asked for.
 */
export type AnswerFlags = {
  readonly keyed?: boolean
  readonly frameHidden?: boolean
  readonly frameCheck?: boolean
  readonly frameView?: boolean
  readonly facts?: LookFacts | undefined
  readonly near?: NearRequest | undefined
}

let requests = 0

/** A name for one look's request, unique in this process, which the parts of that look's selector share. */
export function newRequest(): string {
  requests += 1
  return `r${requests}`
}

/**
 * The selector part that notes each element the selector before it kept, in group `group` of `request`.
 *
 * @example collectPart('r1', 0) // 'retest-look-3f9c…=c:r1:0'
 */
export function collectPart(request: string, group: number): string {
  return ownPart(lookEngineName, `c:${request}:${group}`)
}

/**
 * The selector that answers `request`, read from the document: `groups` groups, each as `collectPart` noted it.
 *
 * @example answerPart('r1', 1, { keyed: true }) // 'retest-look-3f9c…=a:r1:1:k'
 */
export function answerPart(request: string, groups: number, flags: AnswerFlags = {}): string {
  const letters = `${flags.keyed === true ? 'k' : ''}${flags.frameHidden === true ? 'h' : ''}${flags.frameCheck === true ? 'f' : ''}${flags.frameView === true ? 'v' : ''}`
  // The facts a check or a read asked for cross as base64url, which holds no character a selector reads.
  const payload = flags.facts === undefined && flags.near === undefined ? undefined : { ...flags.facts, ...(flags.near === undefined ? {} : { near: flags.near }) }
  const facts = payload === undefined ? '' : `:${Buffer.from(JSON.stringify(payload)).toString('base64url')}`
  return ownPart(lookEngineName, `a:${request}:${groups}:${letters}${facts}`)
}

/**
 * The selector part that keeps an element only when it is shown, or with `false` only when it is hidden, as the look reads
 * an element's `visible` for `toBeVisible`: a filter's `visible`, judged in Playwright's own world as every look is.
 *
 * @example visiblePart(true) // 'retest-look-3f9c…=v:1'
 */
export function visiblePart(shown: boolean): string {
  return ownPart(lookEngineName, `v:${shown ? 1 : 0}`)
}

/**
 * The selector part that keeps an element only when it is the node a keyed look gave `key`, in this document. Once the
 * page has removed that node it fails at once, with `pinGoneText`, so no wait for it waits out its time.
 *
 * @example pinPart('0f3a-2') // 'retest-look-3f9c…=p:0f3a-2'
 */
export function pinPart(key: string): string {
  return ownPart(lookEngineName, `p:${key}`)
}


/**
 * The selector that finds the node a keyed look gave `key` wherever it now is in the document, while it is there.
 *
 * @example pinnedAnywherePart('0f3a-2') // 'retest-look-3f9c…=q:0f3a-2'
 */
export function pinnedAnywherePart(key: string): string {
  return ownPart(lookEngineName, `q:${key}`)
}

/** Lane D6: the selector part that notes each element the selector before it kept as a field Retest typed a secret into. */
export const markPart: string = ownPart(lookEngineName, 'm')

/** The selector that answers with the document's address, title and change count alone. */
export const changesPart: string = ownPart(lookEngineName, 'n')

/**
 * The engine's answer as its element's text gives it, or an error that says the text is not Retest's engine answering,
 * since only Retest's own engine writes it.
 */
export function readAnswer(text: string | null, groups: number): EngineAnswer {
  if (text === null) throw new Error('The look engine answered with no text')
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    throw new Error('The look engine answered with text that is not JSON')
  }
  const read = parse(answerSchema, value)
  if (!read.ok) throw new Error(`The look engine answered a look Retest cannot read: ${read.issues.map((issue) => `${issue.path} ${issue.message}`).join('; ')}`)
  if (read.value.reads.length !== groups) throw new Error(`The look engine answered ${read.value.reads.length} reads for ${groups} groups`)
  return read.value
}
