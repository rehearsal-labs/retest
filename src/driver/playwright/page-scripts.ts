import { titleReadLimit } from '../../protocol/page-facts.ts'

// The layout look's page function, which the driver's measure runs in Playwright's own world, where page scripts cannot
// reach or replace it, and the helpers it is built from. Values arrive as call arguments and are never written into this
// source; Retest's own limits are.

// Matches text the way `matchesText` in text-match.ts does, which a unit test checks. A pattern is a RegExp's source and
// flags, searched for in the normalised text; its position is reset for every text, so a g or y flag carries none.
export const textMatchHelper: string = String.raw`
  const normalize = (text) => text.trim().replace(/\s+/g, ' ')
  const textMatcher = (wanted, exact) => {
    if (typeof wanted !== 'string') {
      const pattern = new RegExp(wanted.pattern, wanted.flags)
      return (text) => {
        pattern.lastIndex = 0
        return pattern.test(normalize(text))
      }
    }
    const target = normalize(wanted)
    const lowered = target.toLowerCase()
    return exact ? (text) => normalize(text) === target : (text) => normalize(text).toLowerCase().includes(lowered)
  }
`

// How the page's tree reaches through open shadow roots. `parentOf` is an element's parent element, or for the top of
// a shadow tree its host, and `holds` whether a node is inside another, its own tree or a shadow tree inside it.
// `drawnIn` says a node is drawn inside an element as the page lays it out, through the slots that show it, and
// `reaches` that input at a node reaches an element, either way. `elementAt` and `focusedElement` follow the hit test
// and the focus into open shadow roots, where the document alone stops at the host. `outsideClosedRoots` says a node is
// in no closed root: a closed root keeps its inside to itself.
const treeHelper = String.raw`
  const parentOf = (node) => node.parentElement ?? (node.parentNode instanceof ShadowRoot ? node.parentNode.host : null)
  const holds = (root, node) => {
    for (let current = node; current !== null; ) {
      if (root === current || root.contains(current)) return true
      const tree = current.getRootNode()
      current = tree instanceof ShadowRoot ? tree.host : null
    }
    return false
  }
  const shownParent = (node) => node.assignedSlot ?? parentOf(node)
  const drawnIn = (element, node) => {
    for (let current = node; current !== null && current !== undefined; current = shownParent(current)) if (current === element) return true
    return false
  }
  const reaches = (element, node) => holds(element, node) || drawnIn(element, node)
  // The document names the host for what its open root draws at a point, and a root names the host again for the
  // host's own text that one of its slots draws: that text's slot is what is drawn there.
  const slotAt = (host, x, y) => {
    if (!host.shadowRoot) return null
    for (const child of host.childNodes) {
      if (child.nodeType !== Node.TEXT_NODE || !child.assignedSlot) continue
      const range = document.createRange()
      range.selectNodeContents(child)
      if ([...range.getClientRects()].some((box) => x >= box.left && x <= box.right && y >= box.top && y <= box.bottom)) return child.assignedSlot
    }
    return null
  }
  const elementAt = (x, y) => {
    let found = document.elementFromPoint(x, y)
    while (found !== null && found.shadowRoot) {
      const inner = found.shadowRoot.elementFromPoint(x, y)
      if (inner === null || inner === found) break
      found = inner
    }
    return found === null ? null : (slotAt(found, x, y) ?? found)
  }
  const focusedElement = () => {
    let focused = document.activeElement
    while (focused !== null && focused.shadowRoot?.activeElement) focused = focused.shadowRoot.activeElement
    return focused
  }
  // Only an open root is its host's shadowRoot. A closed root, or the browser's own inside a control, is not; and
  // reading such a root's mode stops Chrome's renderer for the browser's own.
  const outsideClosedRoots = (node) => {
    for (let root = node.getRootNode(); root instanceof ShadowRoot; root = root.host.getRootNode()) if (root.host.shadowRoot !== root) return false
    return true
  }
`

const helpers = String.raw`
  ${textMatchHelper}
  ${treeHelper}
  // An element's text is that of its text nodes and descendants, except inside elements whose content no one reads,
  // then that of its open shadow root, as Playwright reads it. Text a slot shows stays its own element's: a slot holds
  // only its fallback, so a match on the text of <my-button>Pay now</my-button> is <my-button>, whose box is drawn.
  const skipped = ['script', 'style', 'template', 'noscript']
  const isText = (node) => node.nodeType === Node.TEXT_NODE
  const holdsText = (node) => node instanceof Element && !skipped.includes(node.localName)
  const childrenOf = (node) => (node instanceof Element && node.shadowRoot ? [...node.childNodes, ...node.shadowRoot.childNodes] : [...node.childNodes])
  // What a node shows inside it, as the page lays it out: an open shadow root's content in place of the host's
  // children, which its slots show where they stand, and a slot's assigned nodes, or its own when none are assigned.
  // The host's children no slot takes come last, so every node is reached once.
  const shownIn = (node) => {
    if (node instanceof HTMLSlotElement) {
      const assigned = node.assignedNodes()
      return assigned.length > 0 ? assigned : [...node.childNodes]
    }
    const shadow = node instanceof Element ? node.shadowRoot : null
    if (!shadow) return [...node.childNodes]
    return [...shadow.childNodes, ...[...node.childNodes].filter((child) => !child.assignedSlot)]
  }
  const textOf = (element) => {
    let text = ''
    for (const child of childrenOf(element)) {
      if (isText(child)) text += child.data
      else if (holdsText(child)) text += textOf(child)
    }
    return text
  }
  const documentOrder = (first, second) => (first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1)
  // Every element by its place in a walk of what each node shows, from the document down: the order the page shows
  // them in, across shadow roots.
  const shownOrder = () => {
    const order = new Map()
    const walk = (node) => {
      for (const child of shownIn(node)) {
        if (!(child instanceof Element) || order.has(child)) continue
        order.set(child, order.size)
        walk(child)
      }
    }
    walk(document)
    return order
  }
  // Matches in one tree keep the document's order. Matches across shadow roots, which the document cannot order, take
  // the order the page shows them in.
  const ordered = (elements) => {
    if (elements.length < 2) return elements
    const unique = [...new Set(elements)]
    const tree = unique[0].getRootNode()
    if (unique.every((element) => element.getRootNode() === tree)) return unique.sort(documentOrder)
    const order = shownOrder()
    const place = (element) => order.get(element) ?? order.size
    return unique.sort((first, second) => place(first) - place(second))
  }
  // Inside each root, never a root itself: a step after the first looks inside the elements the step before kept. The
  // first step's roots are null, the whole document.
  const inside = (roots) => (element) => roots.some((root) => root !== element && holds(root, element))
  // Every open shadow root of the document, roots inside roots included, read once for each resolution.
  let openRoots = null
  const shadowRoots = () => {
    if (openRoots !== null) return openRoots
    openRoots = []
    const visit = (holder) => {
      for (const element of holder.querySelectorAll('*')) {
        if (!element.shadowRoot) continue
        openRoots.push(element.shadowRoot)
        visit(element.shadowRoot)
      }
    }
    visit(document)
    return openRoots
  }
  // A selector list split as CSS reads it, outside quotes, brackets and parentheses: each selector as its compound
  // selectors, the last one rightmost, each with the combinator before it.
  const splitSelector = (selector) => {
    const list = []
    let parts = []
    let compound = ''
    let combinator = null
    let depth = 0
    let quote = null
    const close = () => {
      if (compound.trim() === '') return
      parts.push({ combinator: parts.length === 0 ? null : (combinator ?? ' '), compound: compound.trim() })
      compound = ''
      combinator = null
    }
    for (let index = 0; index < selector.length; index += 1) {
      const character = selector[index]
      if (character === '\\') {
        compound += character + (selector[index + 1] ?? '')
        index += 1
      } else if (quote !== null) {
        compound += character
        if (character === quote) quote = null
      } else if (character === '"' || character === "'") {
        quote = character
        compound += character
      } else if (character === '(' || character === '[') {
        depth += 1
        compound += character
      } else if (character === ')' || character === ']') {
        depth -= 1
        compound += character
      } else if (depth > 0) {
        compound += character
      } else if (character === ',') {
        close()
        list.push(parts)
        parts = []
      } else if (character === '>' || character === '+' || character === '~') {
        close()
        combinator = character
      } else if (/\s/.test(character)) {
        close()
        if (parts.length > 0) combinator ??= ' '
      } else {
        compound += character
      }
    }
    close()
    list.push(parts)
    return list
  }
  // :scope names the element a scoped step looks inside, and the root element for the document.
  const matchesCompound = (element, compound, scope) => (compound.includes(':scope') ? element === scope && element.matches(compound) : element.matches(compound))
  const matchesFrom = (element, parts, index, scope) => {
    const { compound, combinator } = parts[index]
    if (!matchesCompound(element, compound, scope)) return false
    if (index === 0) return true
    if (combinator === '>') {
      const parent = parentOf(element)
      return parent !== null && matchesFrom(parent, parts, index - 1, scope)
    }
    if (combinator === '+') {
      const before = element.previousElementSibling
      return before !== null && matchesFrom(before, parts, index - 1, scope)
    }
    const next = combinator === '~' ? (current) => current.previousElementSibling : parentOf
    for (let current = next(element); current !== null; current = next(current)) if (matchesFrom(current, parts, index - 1, scope)) return true
    return false
  }
  // The elements a CSS selector matches inside a root, or the whole document for null, through open shadow roots, as
  // Playwright's CSS engine matches: each compound selector of a selector may stand on either side of a shadow root's
  // edge. The browser matches the tree the root is in, and refuses a selector it cannot read; Retest matches the rest,
  // inside shadow roots, compound by compound, with the browser's own matching for each.
  const cssIn = (root, selector) => {
    const scope = root ?? document
    const matched = [...scope.querySelectorAll(selector)]
    const shadows = shadowRoots().filter((shadow) => root === null || holds(root, shadow.host))
    const inShadowTree = root !== null && root.getRootNode() instanceof ShadowRoot
    if (shadows.length === 0 && !inShadowTree) return matched
    const list = splitSelector(selector)
    const scopeElement = root ?? document.documentElement
    if (list.every((parts) => parts.length === 1) && !selector.includes(':scope')) {
      return ordered([...matched, ...shadows.flatMap((shadow) => [...shadow.querySelectorAll(selector)])])
    }
    const candidates = [...(inShadowTree ? scope.querySelectorAll('*') : []), ...shadows.flatMap((shadow) => [...shadow.querySelectorAll('*')])]
    const pierced = candidates.filter((element) => list.some((parts) => parts.length > 0 && matchesFrom(element, parts, parts.length - 1, scopeElement)))
    return ordered([...matched, ...pierced])
  }
  const under = (roots, selector) => {
    if (roots === null) return cssIn(null, selector)
    return ordered(roots.flatMap((root) => cssIn(root, selector)))
  }
  // The innermost elements whose text matches: an element that holds a match is left out for it. Pushed after
  // their children, in a walk of each element's children then its open root's.
  const byText = (wanted, exact, roots) => {
    const matches = textMatcher(wanted, exact)
    const found = []
    const visit = (element) => {
      let text = ''
      let below = false
      for (const child of childrenOf(element)) {
        if (isText(child)) text += child.data
        else if (holdsText(child)) {
          const inner = visit(child)
          text += inner.text
          below ||= inner.matched
        }
      }
      const matched = below || matches(text)
      if (matched && !below) found.push(element)
      return { text, matched }
    }
    if (roots !== null) {
      for (const root of roots) for (const child of childrenOf(root)) if (holdsText(child)) visit(child)
      return ordered(found)
    }
    const root = document.body ?? document.documentElement
    if (root !== null) visit(root)
    return ordered(found)
  }
  // By Playwright's rules a label names any element through its aria-label, or through the text of the elements its
  // aria-labelledby names, in the element's own tree, as the browser reads it: a shadow root's ids are its own.
  const byLabelled = ({ text, exact }, roots) => {
    const matches = textMatcher(text, exact)
    const labelledBy = (element) => {
      const tree = element.getRootNode()
      return (element.getAttribute('aria-labelledby') ?? '').split(/\s+/).filter((id) => id !== '').map((id) => tree.getElementById?.(id)?.textContent ?? '').join(' ')
    }
    const labels = (element) => [element.getAttribute('aria-label'), element.hasAttribute('aria-labelledby') ? labelledBy(element) : null]
    return under(roots, '[aria-label], [aria-labelledby]').filter((element) => labels(element).some((label) => label !== null && matches(label)))
  }
  // A file input a label names: through a <label> for it or around it, its aria-label, or the elements its
  // aria-labelledby names. Chrome's tree names an unlabelled file input after its own button's text, which no page
  // wrote and which changes with the browser's language, so a file input is found by its label alone. One that is not
  // shown, or that aria-hidden or inert hides, is left out, as the tree leaves out what it hides.
  const byFileLabel = ({ text, exact }, roots) => {
    const matches = textMatcher(text, exact)
    const labelledBy = (element) => {
      const tree = element.getRootNode()
      return (element.getAttribute('aria-labelledby') ?? '').split(/\s+/).filter((id) => id !== '').map((id) => tree.getElementById?.(id)?.textContent ?? '').join(' ')
    }
    const names = (input) => [...[...(input.labels ?? [])].map(textOf), input.getAttribute('aria-label'), input.hasAttribute('aria-labelledby') ? labelledBy(input) : null]
    const shown = (input) => input.checkVisibility({ visibilityProperty: true }) && input.closest('[aria-hidden="true"], [inert]') === null
    return under(roots, 'input').filter((input) => input.type === 'file' && shown(input) && names(input).some((name) => name !== null && matches(name)))
  }
  // Every word an element in an open root could take its name from: the text and attribute values of the root, and of
  // its host and every host around it, whose own content the root's slots can show.
  const nameWordsOf = (shadow) => {
    const parts = []
    const read = (node) => {
      parts.push(node.textContent ?? '')
      for (const element of node.querySelectorAll('*')) for (const attribute of element.attributes) parts.push(attribute.value)
    }
    read(shadow)
    for (let host = shadow.host; host !== null; ) {
      for (const attribute of host.attributes) parts.push(attribute.value)
      read(host)
      const tree = host.getRootNode()
      host = tree instanceof ShadowRoot ? tree.host : null
    }
    return normalize(parts.join(' ')).toLowerCase()
  }
  // Whether an open root could hold an element the step finds by role or label: one of its candidates, which a custom
  // element always is, since it can give itself a role, and, for a name, every word of it among the root's words, or an
  // element whose name the page never writes.
  const holdsCandidate = (shadow, step) => {
    const candidate = shadow.querySelector(step.shadow.candidates) !== null || [...shadow.querySelectorAll('*')].some((element) => element.localName.includes('-'))
    if (!candidate || step.shadow.named === null) return candidate
    if (step.shadow.unnamed !== null && shadow.querySelector(step.shadow.unnamed) !== null) return true
    const words = nameWordsOf(shadow)
    return step.shadow.named.split(' ').every((word) => words.includes(word))
  }
  // The host of the first open shadow root inside the roots, or in the document for null, that could hold an element
  // the step finds, by its name, or null.
  const shadowHostIn = (roots, step) => {
    const shadow = shadowRoots().find((each) => (roots === null || roots.some((root) => holds(root, each.host))) && holdsCandidate(each, step))
    return shadow === undefined ? null : '<' + shadow.host.localName + '>'
  }
  const findStep = (step, roots, elements) => {
    if (step.by === 'testId') return under(roots, '[data-testid]').filter((element) => element.getAttribute('data-testid') === step.value)
    if (step.by === 'text') return byText(step.text, step.exact, roots)
    if (step.by === 'placeholder') {
      const matches = textMatcher(step.text, step.exact)
      return under(roots, '[placeholder]').filter((element) => matches(element.getAttribute('placeholder') ?? ''))
    }
    if (step.by === 'css') return under(roots, step.selector)
    const fileInputs = step.files === undefined ? [] : byFileLabel(step.files, roots)
    const named = [...elements.slice(step.from, step.from + step.count), ...fileInputs].filter(outsideClosedRoots)
    const kept = roots === null ? named : named.filter(inside(roots))
    return ordered(step.labelled === undefined ? kept : [...kept, ...byLabelled(step.labelled, roots)])
  }
  // A pick keeps one match: the first, the last, or the one at an index, counted from the end when negative.
  const pickFrom = (found, pick) => {
    if (pick === null || pick === undefined) return found
    const index = pick === 'first' ? 0 : pick === 'last' ? found.length - 1 : pick < 0 ? found.length + pick : pick
    const kept = found[index]
    return kept === undefined ? [] : [kept]
  }
  // Resolves the steps in order. A CSS selector the page cannot read is named, with the step it is in. When nothing
  // is left, empty names the first step that kept nothing and how many it matched before its pick, unless that is
  // the last step and it matched nothing, which the count of none already says. A role or label step of an engine whose
  // tree does not look inside shadow roots, which carries its shadow candidates, finds nothing where an open root inside its search
  // could hold what it asks for, and names that root's host.
  const resolve = (query, elements) => {
    openRoots = null
    let roots = null
    const last = query.steps.length - 1
    for (const [index, step] of query.steps.entries()) {
      const host = step.by === 'elements' && step.shadow !== undefined ? shadowHostIn(roots, step) : null
      if (host !== null) return { found: [], empty: null, invalid: null, shadow: host }
      let matched
      try {
        matched = findStep(step, roots, elements)
      } catch (error) {
        if (step.by !== 'css' || !(error instanceof DOMException)) throw error
        return { found: [], empty: null, invalid: { step: index, message: error.message }, shadow: null }
      }
      roots = pickFrom(matched, step.pick)
      if (roots.length > 0) continue
      const said = index === last && matched.length === 0
      return { found: [], empty: said ? null : { step: index, matched: matched.length }, invalid: null, shadow: null }
    }
    return { found: roots ?? [], empty: null, invalid: null, shadow: null }
  }
  // A document inside a frame that is hidden in the page shows none of its elements, whatever its own styles say.
  const isVisible = (element) => {
    if (globalThis.retestFrameHidden === true) return false
    if (!element.checkVisibility() || getComputedStyle(element).visibility !== 'visible') return false
    const box = element.getBoundingClientRect()
    return box.width > 0 && box.height > 0
  }
`

// A page's title as it has it, up to Retest's limit and never inside a surrogate pair, so no page can send a title
// of any size. The parent redacts it before it cleans or cuts it.
const titleHelper = String.raw`
  const titleOf = () => {
    const title = document.title
    if (title.length <= ${titleReadLimit}) return title
    const code = title.charCodeAt(${titleReadLimit} - 1)
    return title.slice(0, code >= 0xd800 && code <= 0xdbff ? ${titleReadLimit} - 1 : ${titleReadLimit})
  }
`

// The page a command went to, read in the same call that checks or reads the element: its address and its title,
// as the page has them. The browser keeps the origin and path.
const pageFactsHelper = String.raw`
  ${titleHelper}
  const pageFacts = () => ({ href: location.href, title: titleOf() })
`

/**
 * Reads what a layout look measures, all in this one call, so no script of the page runs between the elements it
 * reads. For each query's one match inside the body it lists that element and every element around it up to the
 * body, as the page lays them out through open shadow roots, each once and after its parent, with its client rect, the parts of its computed style a layout rule reads,
 * whether it holds text of its own, whether it is a field, and how far its content runs past its client box; with
 * `words`, also the first `limit` elements inside it. It reads the viewport's size, the root's client and scroll
 * widths, and the root's and the body's horizontal overflow. It applies no rule: the parent measures what it read.
 * Returns the reading and the page it read it on, or the first CSS selector the page could not read, or the host of an
 * open shadow root, each with its query's place. Never waits, and sends no input.
 */
export const layoutFunction: string = `function readLayout(words, limit, queries, ...elements) {
  ${helpers}
  ${pageFactsHelper}
  const root = document.documentElement
  const body = document.body
  const nodes = []
  const places = new Map()
  const styleOf = (element) => {
    const style = getComputedStyle(element)
    return {
      display: style.display,
      visibility: globalThis.retestFrameHidden === true ? 'hidden' : style.visibility,
      opacity: Number(style.opacity),
      position: style.position,
      overflowX: style.overflowX,
      overflowY: style.overflowY,
      textOverflow: style.textOverflow,
      lineClamp: style.getPropertyValue('-webkit-line-clamp'),
    }
  }
  const boxOf = (element) => {
    const rect = element.getBoundingClientRect()
    return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom }
  }
  const ownWords = (element) => [...element.childNodes].some((child) => child.nodeType === Node.TEXT_NODE && child.data.trim() !== '')
  const isField = (element) => element instanceof HTMLInputElement || element instanceof HTMLSelectElement || element instanceof HTMLTextAreaElement
  // The element around another as the page lays it out: the slot that shows it, or its parent, or for the top of a
  // shadow tree its host.
  const layoutParent = (element) => element.assignedSlot ?? element.parentElement ?? (element.parentNode instanceof ShadowRoot ? element.parentNode.host : null)
  // The first elements the page shows inside an element, through open shadow roots, up to the limit.
  const shownBelow = (element) => {
    const found = []
    const walk = (node) => {
      for (const child of shownIn(node)) {
        if (found.length >= limit) return
        if (!(child instanceof Element)) continue
        found.push(child)
        walk(child)
      }
    }
    walk(element)
    return found
  }
  // Lists the element after every element around it that is not listed yet, up to the body, which starts every list.
  const placeOf = (element) => {
    const chain = []
    for (let current = element; current !== null && !places.has(current); current = current === body ? null : layoutParent(current)) chain.push(current)
    for (const current of chain.reverse()) {
      const parent = current === body ? -1 : places.get(layoutParent(current))
      const overrun = { across: current.scrollWidth - current.clientWidth, down: current.scrollHeight - current.clientHeight }
      places.set(current, nodes.length)
      nodes.push({ parent, box: boxOf(current), style: styleOf(current), words: ownWords(current), field: isField(current), overrun })
    }
    return places.get(element)
  }
  const targets = []
  for (const [place, query] of queries.entries()) {
    const resolved = resolve(query, elements)
    if (resolved.invalid !== null) return { invalid: resolved.invalid, query: place }
    if (resolved.shadow !== null) return { shadow: resolved.shadow, query: place }
    const { found } = resolved
    const empty = resolved.empty === null ? {} : { emptyStep: resolved.empty }
    const element = found.length === 1 ? found[0] : null
    const inBody = element !== null && body !== null && element !== body && holds(body, element)
    const node = inBody ? placeOf(element) : null
    const inner = inBody && words ? shownBelow(element).map(placeOf) : []
    targets.push({ count: found.length, ...empty, node, inner })
  }
  const page = {
    width: innerWidth,
    height: innerHeight,
    edge: root.clientWidth,
    scrollWidth: root.scrollWidth,
    rootOverflowX: getComputedStyle(root).overflowX,
    bodyOverflowX: body === null ? null : getComputedStyle(body).overflowX,
  }
  return { reading: { targets, nodes, page }, page: pageFacts() }
}`
