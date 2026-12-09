import type { Schema } from '../../protocol/schema.ts'
import type { Locator, Page, Playwright } from './library.ts'
import { randomBytes } from 'node:crypto'
import { parse } from '../../protocol/schema.ts'
import { orIn, ownPart, ownPartIn } from './joined-selector.ts'

// What the actions read of the page before and after their input, read where the page's own scripts cannot reach.
// Playwright runs a selector engine registered with `contentScript: true` in its own utility world on Chromium, Firefox
// and WebKit (probe A2, fact 5; probe A1, route 1), where the page's changes to the DOM's functions do not reach. This
// file registers one such engine, named `retest-action-` and a part made for the process, before any page opens, since
// Playwright gives each document only the engines registered when it first queries it. A read is a selector of that
// engine after the element's own locator: the engine runs on the element, or on the document for the page, answers with
// an element it makes and never puts in the page, holding the answer as text, and Playwright's `textContent()`, which
// also runs in the utility world, reads it. Some reads change what a person could change without input, as the old
// drivers' readiness looks did: one scrolls the element into view, one moves the keyboard focus to it. None sends
// input, clicks or sets a value.
//
// The engine finds one element too: the one visible label of a hidden native control, which `check` clicks.

/** The name of Retest's selector engine, registered once for the process, and made for it so no test's string can name it. */
export const actionEngineName: string = `retest-action-${randomBytes(8).toString('hex')}`

// The engine's source, a script that evaluates to the engine. Retest compiles without the DOM's types, so it is text.
// Elements are told apart by their names, never by `instanceof`, which Firefox's utility world answers through its own
// wrappers.
const engineSource = String.raw`(() => {
  const html = 'http://www.w3.org/1999/xhtml'
  const fieldTypes = ['text', 'search', 'email', 'url', 'tel', 'password', 'number']
  const scriptedTypes = ['date', 'time', 'datetime-local', 'month', 'week', 'range', 'color']
  const checkableRoles = { checkbox: 'checkbox', switch: 'checkbox', menuitemcheckbox: 'checkbox', radio: 'radio', menuitemradio: 'radio' }
  const named = (node, name) => node !== null && node.nodeType === 1 && node.localName === name && node.namespaceURI === html
  const normalize = (text) => text.trim().replace(/\s+/g, ' ')
  const describe = (element) => {
    let text = '<' + element.localName
    for (const name of ['id', 'class', 'data-testid']) {
      const value = element.getAttribute(name)
      if (value !== null) text += ' ' + name + '="' + value + '"'
    }
    return text + '>'
  }
  const describeField = (element) => (named(element, 'input') ? '<input type="' + element.type + '">' : '<' + element.localName + '>')
  const parentOf = (node) => {
    if (node.assignedSlot) return node.assignedSlot
    if (node.parentElement) return node.parentElement
    const parent = node.parentNode
    return parent !== null && parent.nodeType === 11 && parent.host ? parent.host : null
  }
  const reaches = (element, node) => {
    for (let current = node; current !== null; current = parentOf(current)) if (current === element) return true
    return false
  }
  // As Playwright reads it: the element or an element around it, across shadow roots, has the inert attribute.
  const isInert = (element) => {
    for (let current = element; current !== null; current = parentOf(current)) if (current.nodeType === 1 && current.hasAttribute('inert')) return true
    return false
  }
  const isVisible = (element) => {
    if (typeof element.checkVisibility === 'function' && !element.checkVisibility()) return false
    if (getComputedStyle(element).visibility !== 'visible') return false
    const box = element.getBoundingClientRect()
    return box.width > 0 && box.height > 0
  }
  const isDisabled = (element) => {
    if (element.matches(':disabled')) return true
    for (let current = element; current !== null; current = parentOf(current)) {
      if (current.nodeType !== 1) continue
      const value = current.getAttribute('aria-disabled')
      if (value === 'true') return true
      if (value === 'false') return false
    }
    return false
  }
  const isReadOnly = (element) => {
    if ((named(element, 'input') || named(element, 'textarea')) && element.readOnly) return true
    return element.getAttribute('aria-readonly') === 'true'
  }
  const viewport = () => {
    const view = visualViewport
    return { left: view.offsetLeft, top: view.offsetTop, right: view.offsetLeft + view.width, bottom: view.offsetTop + view.height }
  }
  const visibleCentre = (box) => {
    const view = viewport()
    const left = Math.max(box.left, view.left)
    const right = Math.min(box.right, view.right)
    const top = Math.max(box.top, view.top)
    const bottom = Math.min(box.bottom, view.bottom)
    if (right <= left || bottom <= top) return null
    return { x: (left + right) / 2, y: (top + bottom) / 2 }
  }
  const centreInView = (box) => {
    const view = viewport()
    const x = box.left + box.width / 2
    const y = box.top + box.height / 2
    return x >= view.left && x < view.right && y >= view.top && y < view.bottom
  }
  const elementAt = (x, y) => {
    let found = document.elementFromPoint(x, y)
    while (found !== null && found.shadowRoot) {
      const inner = found.shadowRoot.elementFromPoint(x, y)
      if (inner === null || inner === found) break
      found = inner
    }
    return found
  }
  const focusedElement = () => {
    let focused = document.activeElement
    while (focused !== null && focused.shadowRoot && focused.shadowRoot.activeElement) focused = focused.shadowRoot.activeElement
    return focused
  }
  const keepsFocus = (element) => focusedElement() === element && (window === window.top || document.hasFocus())
  const withLabel = (node) => (named(node, 'label') && node.control ? node.control : node)
  const checkable = (element) => {
    if (named(element, 'input') && (element.type === 'checkbox' || element.type === 'radio')) return { native: true, kind: element.type }
    const kind = checkableRoles[(element.getAttribute('role') || '').trim().split(/\s+/)[0]]
    return kind === undefined ? null : { native: false, kind }
  }
  const isChecked = (element, kind) => (kind.native ? element.checked : element.getAttribute('aria-checked') === 'true')
  const visibleLabel = (control) => {
    const labels = [...(control.labels || [])].filter(isVisible)
    return labels.length === 1 ? labels[0] : null
  }
  const blocked = (check, covering) => ({ ok: false, check, covering: covering === undefined ? null : covering })
  // How the element stands for input, in this one task, so no page script runs between the checks and the focus.
  const readiness = (element, ask) => {
    if (!element.isConnected) return blocked('attached')
    if (!isVisible(element)) return blocked('visible')
    if (ask.enabled && isDisabled(element)) return blocked('enabled')
    if (ask.editable && isReadOnly(element)) return blocked('editable')
    // The hit test passes over an inert element to what lies under it, which would read as a cover.
    if ((ask.hit || ask.focus) && isInert(element)) return blocked('inert')
    let point = null
    if (ask.hit && ask.at) {
      // The point of the element the test named, from the top left corner of its padding box, as Playwright reads it.
      const box = element.getBoundingClientRect()
      const at = { x: box.left + element.clientLeft + ask.at.x, y: box.top + element.clientTop + ask.at.y }
      const hit = elementAt(at.x, at.y)
      if (hit === null) return blocked('hit-target')
      if (!reaches(element, hit)) return blocked('hit-target', describe(hit))
      point = at
    } else if (ask.hit) {
      if (!centreInView(element.getBoundingClientRect())) element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
      point = visibleCentre(element.getBoundingClientRect())
      if (point === null) return blocked('in-view')
      const hit = elementAt(point.x, point.y)
      if (hit === null) return blocked('hit-target')
      if (!reaches(element, hit)) return blocked('hit-target', describe(hit))
    }
    if (ask.focus) {
      element.focus({ preventScroll: true })
      if (!keepsFocus(element)) return blocked('focused')
      watchKeys(element)
    }
    return { ok: true, point, scale: visualViewport.scale, view: { left: visualViewport.offsetLeft, top: visualViewport.offsetTop } }
  }
  const fitFill = (control) => {
    if (named(control, 'textarea')) return { status: 'ok' }
    if (named(control, 'input')) {
      // C-014: a date, time, range or colour field is set by script (actions-script.ts), and a line break in a
      // one-line field goes in as the browser takes it, as Playwright's fill puts it in.
      if (scriptedTypes.includes(control.type)) return { status: 'script', type: control.type }
      if (!fieldTypes.includes(control.type)) return { status: 'unsupported', reason: 'field', element: describeField(control) }
      return { status: 'ok' }
    }
    if (control.isContentEditable) return { status: 'ok' }
    return { status: 'unsupported', reason: 'field', element: describeField(control) }
  }
  const fitCheck = (control, checked) => {
    const kind = checkable(control)
    if (kind === null) return { status: 'unsupported', reason: 'checkable', element: describe(control) }
    if (!checked && kind.kind === 'radio') return { status: 'unsupported', reason: 'radio', element: describe(control) }
    if (isChecked(control, kind) === checked) return { status: 'unchanged' }
    const label = kind.native && !isVisible(control) ? visibleLabel(control) : null
    return label === null ? { status: 'ok' } : { status: 'ok', via: 'label' }
  }
  const readChecked = (control) => {
    const kind = checkable(control)
    return { checked: kind === null ? null : isChecked(control, kind) }
  }
  // When the last key reached each element Retest focused for keys, kept in this world for the document's life. A
  // select forgets the keys typed into it a second after the last one, so its next type-ahead waits until that second is
  // up, counted from the last key that arrived: a key a busy page took late is counted when it landed, not from the
  // focus before it, as Firefox's select case under load needs.
  const typing = () => {
    if (globalThis.retestTyped === undefined) globalThis.retestTyped = new WeakMap()
    return globalThis.retestTyped
  }
  const watchKeys = (element) => {
    if (globalThis.retestKeysWatched === undefined) globalThis.retestKeysWatched = new WeakSet()
    if (globalThis.retestKeysWatched.has(element)) return
    globalThis.retestKeysWatched.add(element)
    element.addEventListener('keydown', (event) => {
      if (event.isTrusted) typing().set(element, performance.now())
    }, true)
  }
  const quietFor = (element) => {
    const at = typing().get(element)
    return at === undefined ? 0 : Math.max(0, Math.ceil(1100 - (performance.now() - at)))
  }
  // An option matches a choice when every key the choice names matches: its label, its value, its index, and for
  // selectOption's bare string (C-020) its value or its label.
  const matchesChoice = (option, choice) =>
    (choice.label === undefined || normalize(option.label) === normalize(choice.label)) &&
    (choice.value === undefined || option.value === choice.value) &&
    (choice.index === undefined || option.index === choice.index) &&
    (choice.text === undefined || option.value === choice.text || normalize(option.label) === normalize(choice.text))
  const chooseOptions = (select, choices) => {
    const options = [...select.options]
    const matches = choices.map((choice) => options.filter((option) => matchesChoice(option, choice)))
    const problem = (kind, index) => ({ status: 'option', problem: kind, choice: index, count: matches[index].length })
    const ambiguous = matches.findIndex((found) => found.length > 1)
    if (ambiguous !== -1) return problem('ambiguous', ambiguous)
    const missing = matches.findIndex((found) => found.length === 0)
    if (missing !== -1) return problem('missing', missing)
    const disabled = matches.findIndex((found) => found[0].matches(':disabled'))
    if (disabled !== -1) return problem('disabled', disabled)
    return { status: 'chosen', options: matches.map((found) => found[0]) }
  }
  const isSelection = (select, chosen) => {
    const selected = [...select.selectedOptions]
    return selected.length === new Set(chosen).size && chosen.every((option) => selected.includes(option))
  }
  const typedLabel = (option) => (option.matches(':disabled') ? '' : option.label.trimStart().toLowerCase())
  const typeAhead = (select, keys) => {
    const labels = [...select.options].map(typedLabel)
    let selected = select.selectedIndex
    let typed = ''
    let repeating = null
    for (const key of keys) {
      typed += key
      let prefix = typed
      let offset = 1
      if (key === repeating) prefix = key
      else if (typed.length > 1) {
        repeating = null
        offset = 0
      } else repeating = key
      let index = ((selected < 0 ? 0 : selected) + offset) % labels.length
      for (let step = 0; step < labels.length; step += 1, index = (index + 1) % labels.length) {
        if (labels[index].startsWith(prefix)) {
          selected = index
          break
        }
      }
    }
    return selected
  }
  const typePlan = (select, target) => {
    const characters = Array.from(typedLabel(target))
    if (characters.length === 0) return null
    const typed = (keys) => ({ quietMs: quietFor(select), keys: keys.map((key) => ({ key, toggle: false })) })
    for (let length = 1; length <= characters.length; length += 1) {
      const keys = characters.slice(0, length)
      if (typeAhead(select, keys) === target.index) return typed(keys)
    }
    const keys = []
    for (let count = 0; count < select.options.length; count += 1) {
      keys.push(characters[0])
      if (typeAhead(select, keys) === target.index) return typed(keys)
    }
    return null
  }
  const togglePlan = (select, chosen) => {
    const options = [...select.options]
    const reachable = options.filter((option) => !option.matches(':disabled') && getComputedStyle(option).display !== 'none')
    if (options.some((option) => !reachable.includes(option) && option.selected !== chosen.includes(option))) return null
    const differs = reachable.map((option) => option.selected !== chosen.includes(option))
    const keys = [{ key: 'Home', toggle: true }]
    for (let index = 0; index <= differs.lastIndexOf(true); index += 1) {
      if (index > 0) keys.push({ key: 'ArrowDown', toggle: true })
      if (differs[index]) keys.push({ key: 'Space', toggle: true })
    }
    return { quietMs: 0, keys }
  }
  // WebKit's list box moves its focus without choosing, and toggles with Space, only with spatial navigation on, so a
  // select that takes several options is chosen there as a person can: Home and the arrows to the first option, then
  // Shift and the arrows through the rest, one unbroken run. Options that are not one run cannot be chosen so.
  const runPlan = (select, chosen) => {
    const options = [...select.options]
    const reachable = options.filter((option) => !option.matches(':disabled') && getComputedStyle(option).display !== 'none')
    if (options.some((option) => !reachable.includes(option) && option.selected !== chosen.includes(option))) return null
    const places = []
    for (const [index, option] of reachable.entries()) if (chosen.includes(option)) places.push(index)
    if (places.length === 0) return null
    const first = places[0]
    const last = places[places.length - 1]
    if (last - first + 1 !== places.length) return 'split'
    const keys = [{ key: 'Home', toggle: false, extend: false }]
    for (let index = 0; index < first; index += 1) keys.push({ key: 'ArrowDown', toggle: false, extend: false })
    for (let index = first; index < last; index += 1) keys.push({ key: 'ArrowDown', toggle: false, extend: true })
    return { quietMs: 0, keys }
  }
  // A select as a key-typed choice needs it: the right element, the options named, visible, enabled and not covered,
  // then focused, in this one task, with the keys that make the choice.
  const prepareSelect = (select, request) => {
    if (!named(select, 'select')) return { status: 'unsupported', reason: 'select', element: describe(select) }
    if (request.multiple && !select.multiple) return { status: 'unsupported', reason: 'multiple', element: describe(select) }
    const chosen = chooseOptions(select, request.choices)
    if (chosen.status !== 'chosen') return chosen
    const values = chosen.options.map((option) => option.value)
    if (isSelection(select, chosen.options)) return { status: 'unchanged', values }
    const ready = readiness(select, { enabled: true, editable: false, hit: true, focus: false })
    if (!ready.ok) return { status: 'blocked', check: ready.check, covering: ready.covering }
    const plan = select.multiple ? (request.runs === true ? runPlan(select, chosen.options) : togglePlan(select, chosen.options)) : typePlan(select, chosen.options[0])
    if (plan === 'split') return { status: 'split', element: describe(select) }
    if (plan === null) return { status: 'unreachable', element: describe(select) }
    const focused = readiness(select, { enabled: true, editable: false, hit: false, focus: true })
    if (!focused.ok) return { status: 'blocked', check: focused.check, covering: null }
    return { status: 'ready', plan, want: chosen.options.map((option) => option.label), values }
  }
  const readSelection = (select, choices) => {
    if (!named(select, 'select')) return { status: 'lost', selected: [] }
    const selected = [...select.selectedOptions].map((option) => option.label)
    const chosen = chooseOptions(select, choices)
    return { status: chosen.status === 'chosen' && isSelection(select, chosen.options) ? 'selected' : 'other', selected }
  }
  const fileList = (input) => [...(input.files || [])].map((file) => (file.type === '' ? { name: file.name, size: file.size } : { name: file.name, size: file.size, type: file.type }))
  const fitFiles = (node) => {
    const input = withLabel(node)
    if (!named(input, 'input') || input.type !== 'file') return { status: 'unsupported', element: describe(input) }
    return { status: 'ok', multiple: input.multiple, enabled: !input.disabled, files: fileList(input) }
  }
  // Watches, which listen in this world and stop nothing, kept by token for the document's life.
  const watches = () => {
    if (globalThis.retestWatches === undefined) globalThis.retestWatches = new Map()
    return globalThis.retestWatches
  }
  const watch = (root, token) => {
    const kept = watches()
    if (kept.has(token)) return { armed: true }
    const seen = { drags: [], changes: [], selections: [], changed: 0 }
    const target = root.nodeType === 9 ? null : withLabel(root)
    const onDrag = (event) => {
      if (event.isTrusted) seen.drags.push(event)
    }
    // What the element held as each of its own changes arrived: a select's options, or a file input's files.
    // A select is heard at its input, which comes with the key that changed it, and again at its change.
    const onChange = (event) => {
      if (target === null || event.target !== target) return
      if (named(target, 'select')) {
        seen.selections.push([...target.selectedOptions].map((option) => option.label))
        if (event.type === 'change') seen.changed += 1
      } else if (event.isTrusted && event.type === 'change') seen.changes.push(fileList(target))
    }
    window.addEventListener('dragstart', onDrag, true)
    window.addEventListener('input', onChange, true)
    window.addEventListener('change', onChange, true)
    kept.set(token, { seen, stop: () => {
      window.removeEventListener('dragstart', onDrag, true)
      window.removeEventListener('input', onChange, true)
      window.removeEventListener('change', onChange, true)
    } })
    return { armed: true }
  }
  const heard = (token) => {
    const kept = watches().get(token)
    if (kept === undefined) return { known: false, dragStarted: false, changes: [], selections: [], changed: 0 }
    return { known: true, dragStarted: kept.seen.drags.some((event) => !event.defaultPrevented), changes: kept.seen.changes, selections: kept.seen.selections, changed: kept.seen.changed }
  }
  // A field Retest focused in an earlier task, as it stands once the page's own listeners of that focus have run: its
  // whole text selected, so the text that follows replaces it, whatever the page did to the caret as it took the focus.
  // A field the focus left is left as it is.
  const selectText = (element) => {
    if (!keepsFocus(element)) {
      const active = focusedElement()
      // The element that holds the focus now, or none to name: no element, the body, or the field itself in a document
      // that lost it.
      return { selected: false, focus: active === null || active === element || active === document.body ? null : describe(active) }
    }
    if (named(element, 'input') || named(element, 'textarea')) element.select()
    else {
      const range = document.createRange()
      range.selectNodeContents(element)
      const selection = window.getSelection()
      selection.removeAllRanges()
      selection.addRange(range)
    }
    return { selected: true }
  }
  // What a field holds now, for a fill's read after input (actions-text-held.ts): an input's or a textarea's value, or
  // the text of an element the page lets a person type into, and whether it is a password field, whose failure never
  // says even how long its text is.
  const textHeld = (element) => {
    const password = named(element, 'input') && element.type === 'password'
    if (named(element, 'input') || named(element, 'textarea')) return { field: true, password, text: element.value }
    return { field: false, password: false, text: element.textContent ?? '' }
  }
  const watched = (token) => {
    const kept = watches().get(token)
    if (kept === undefined) return { known: false, dragStarted: false, changes: [], selections: [], changed: 0 }
    kept.stop()
    watches().delete(token)
    return { known: true, dragStarted: kept.seen.drags.some((event) => !event.defaultPrevented), changes: kept.seen.changes, selections: kept.seen.selections, changed: kept.seen.changed }
  }
  const pageView = () => {
    const view = viewport()
    // Playwright's Firefox and WebKit emulate a touch screen with no touch points, but every engine then reports a
    // coarse pointer (measured on Playwright 1.65.1).
    const touch = navigator.maxTouchPoints > 0 || matchMedia('(pointer: coarse)').matches
    return { centre: { x: (view.left + view.right) / 2, y: (view.top + view.bottom) / 2 }, scale: visualViewport.scale, touch }
  }
  // The viewport's size, and the frame element a press at a point of it would reach, through open shadow roots.
  const pointView = (x, y) => {
    let found = document.elementFromPoint(x, y)
    for (let inner = found?.shadowRoot?.elementFromPoint(x, y); inner && inner !== found; inner = found.shadowRoot?.elementFromPoint(x, y)) found = inner
    const frame = found !== null && (named(found, 'iframe') || named(found, 'frame'))
    return { width: innerWidth, height: innerHeight, frame: frame ? describe(found) : null }
  }
  const element = (root) => (root.nodeType === 9 ? root.documentElement : root)
  // A look's lines: each one's element noted under the look's query, then all read in the same call (tree.ts).
  const noted = new Map()
  // A box a person can see, one with display: contents as the element around it shows. Clipped text still counts.
  const seen = (each) => {
    const style = getComputedStyle(each)
    if (style.display === 'contents') return each.parentElement !== null && seen(each.parentElement)
    const box = each.getBoundingClientRect()
    return style.visibility === 'visible' && each.checkVisibility?.({ opacityProperty: true }) !== false && box.width > 0 && box.height > 0 && box.right + scrollX > 0 && box.bottom + scrollY > 0
  }
  // A box a container with hidden overflow cuts off whole, as a closed drawer or a collapsed panel is. A fixed box
  // escapes the containers around it, and is off the canvas when it lies wholly outside the viewport.
  const cutOff = (each) => {
    const box = each.getBoundingClientRect()
    let at = each
    while (at.parentElement !== null && getComputedStyle(at).position !== 'fixed') {
      at = at.parentElement
      const { overflowX, overflowY } = getComputedStyle(at)
      const outer = at.getBoundingClientRect()
      if (['hidden', 'clip'].includes(overflowX) && (box.right <= outer.left || box.left >= outer.right)) return true
      if (['hidden', 'clip'].includes(overflowY) && (box.bottom <= outer.top || box.top >= outer.bottom)) return true
    }
    const panel = at.getBoundingClientRect()
    const { clientWidth, clientHeight } = each.ownerDocument.documentElement
    return getComputedStyle(at).position === 'fixed' && (panel.right <= 0 || panel.bottom <= 0 || panel.left >= clientWidth || panel.top >= clientHeight)
  }
  // The start of an element's tag, with the attributes that find it in the source, in the source's order.
  const tagOf = (each) => '<' + each.localName + [...each.attributes].filter(({ name }) => ['id', 'class', 'type', 'name'].includes(name)).map(({ name, value }) => ' ' + name + '="' + value + '"').join('') + '>'
  // A role and a text as Playwright reads them: a role's first word; a list's chosen options only; no frame's text.
  const roleOf = (each) => (each.getAttribute('role') || '').trim().split(/\s+/)[0]
  const lineText = (node) => {
    if (node.nodeType === 3) return node.nodeValue
    if (node.nodeType === 1 && ['script', 'style', 'noscript', 'template', 'datalist', 'iframe'].includes(node.localName)) return ''
    if (node.nodeType === 1 && (named(node, 'select') || ['listbox', 'combobox'].includes(roleOf(node)))) return [...node.querySelectorAll('option:checked, [aria-selected="true"]')].map((option) => option.textContent).join(', ')
    return [...node.childNodes].map(lineText).join('') + (node.shadowRoot ? lineText(node.shadowRoot) : '')
  }
  const lines = (request) => {
    const roots = noted.get(request.query) ?? []
    const lined = new Set(roots)
    noted.clear()
    const idOf = (each) => (request.attribute === null ? null : each.getAttribute(request.attribute) || null)
    // The test ids inside a line's element, but for another line's, and what has a line of its own and what it holds.
    const idsIn = (node) => [...node.children, ...(node.shadowRoot?.children ?? [])].flatMap((child) => {
      if (lined.has(child) || child.matches('a[href], button, input, select, textarea, output, iframe') || ['listbox', 'combobox', 'status', 'alert', 'button', 'link'].includes(roleOf(child))) return []
      return [...(idOf(child) !== null && seen(child) ? [{ id: idOf(child), text: normalize(lineText(child)) }] : []), ...idsIn(child)]
    })
    const lineOf = (root) => ({ text: normalize(lineText(root)), shown: seen(root) && !(request.controls && cutOff(root)), id: idOf(root), ids: request.attribute === null ? [] : idsIn(root), ...(request.controls ? { tag: tagOf(root) } : {}) })
    return Array.from({ length: request.count }, (_, index) => (roots[index] === undefined ? null : lineOf(roots[index])))
  }
  const read = (root, request) => {
    switch (request.read) {
      case 'fit-fill':
        return fitFill(withLabel(element(root)))
      case 'fit-check':
        return fitCheck(element(root), request.checked === true)
      case 'checked':
        return readChecked(element(root))
      case 'ready':
        // A fill acts on the control of the label it was given, as Playwright's does.
        return readiness(request.ask.editable ? withLabel(element(root)) : element(root), request.ask)
      case 'select':
        return prepareSelect(element(root), request)
      case 'selection':
        return readSelection(element(root), request.choices)
      case 'files':
        return fitFiles(element(root))
      case 'watch':
        return watch(root, request.token)
      case 'watched':
        return watched(request.token)
      case 'heard':
        return heard(request.token)
      case 'select-text':
        return selectText(withLabel(element(root)))
      case 'text-held':
        return textHeld(withLabel(element(root)))
      case 'page':
        return pageView()
      case 'point':
        return pointView(request.x, request.y)
      case 'lines':
        return lines(request)
    }
    throw new Error('Retest asked its selector engine for a read it does not know: ' + String(request.read))
  }
  const answer = (value) => {
    const node = document.createElement('retest-answer')
    node.textContent = JSON.stringify(value)
    return node
  }
  const run = (root, body) => {
    const request = JSON.parse(decodeURIComponent(body))
    if (request.find === 'label') {
      const label = root.nodeType === 1 ? visibleLabel(root) : null
      return label === null ? [] : [label]
    }
    if (request.note === 'line') {
      noted.set(request.query, Object.assign(noted.get(request.query) ?? [], { [request.index]: element(root) }))
      return []
    }
    return [answer(read(root, request))]
  }
  return {
    query: (root, body) => run(root, body)[0] || null,
    queryAll: (root, body) => run(root, body),
  }
})()`

let registering: Promise<void> | undefined

/**
 * Registers Retest's selector engine with the library, once for the process, before any page opens. Playwright gives a
 * document the engines registered when it first queries it, so a later registration would not reach pages already open.
 *
 * @example await registerActionEngine(await import('playwright'))
 */
export function registerActionEngine(library: Playwright): Promise<void> {
  registering ??= library.selectors.register(actionEngineName, { content: engineSource }, { contentScript: true })
  return registering
}

/** A read the engine answers, as the actions ask it. */
export type ActionRead =
  | { readonly read: 'fit-fill' }
  | { readonly read: 'fit-check'; readonly checked: boolean }
  | { readonly read: 'checked' }
  | { readonly read: 'ready'; readonly ask: ReadinessAsk }
  | { readonly read: 'select'; readonly choices: readonly unknown[]; readonly multiple: boolean; readonly runs: boolean }
  | { readonly read: 'selection'; readonly choices: readonly unknown[] }
  | { readonly read: 'files' }
  | { readonly read: 'watch'; readonly token: string }
  | { readonly read: 'watched'; readonly token: string }
  | { readonly read: 'heard'; readonly token: string }
  | { readonly read: 'select-text' }
  | { readonly read: 'text-held' }
  | { readonly read: 'page' }
  | { readonly read: 'point'; readonly x: number; readonly y: number }
  | { readonly read: 'lines'; readonly query: string; readonly count: number; readonly attribute: string | null; readonly controls?: true }

/**
 * What a readiness read checks, in order, beyond being attached and visible: `enabled`, `editable`, `hit` (scrolled
 * into view when its centre is not, and nothing else at its visible centre, or at the point `at` of it), and
 * `focus` (focused, and keeping the focus in the same task).
 */
export type ReadinessAsk = { readonly enabled: boolean; readonly editable: boolean; readonly hit: boolean; readonly focus: boolean; readonly at?: { readonly x: number; readonly y: number } }

/** Where a read runs: on the one element a locator finds, or on the page's document. */
export type ReadScope = { readonly locator: Locator } | { readonly page: Page }

/**
 * Asks the engine one read on `scope` and checks its answer against `schema`. Playwright's `textContent()` waits until
 * the scope's locator matches, so the read takes `timeoutMs`, at least one millisecond. A locator that matches several
 * elements fails as Playwright's strict mode fails it. `notes` are the `note` parts a `lines` read reads.
 *
 * @example const fit = await readInPlaywrightWorld({ locator }, { read: 'fit-fill' }, fitFillSchema, 500)
 */
export async function readInPlaywrightWorld<T>(scope: ReadScope, request: ActionRead, schema: Schema<T>, timeoutMs: number, notes: readonly Locator[] = []): Promise<T> {
  // Playwright evaluates `a.or(b)` as a's parts, then b from the document, in one call: so each note is taken first.
  const target = [...notes, ownPartIn('locator' in scope ? scope.locator : scope.page, actionEngineName, actionPart(request))].reduce((left, right) => orIn(left, right))
  const text = await target.textContent({ timeout: Math.max(1, Math.ceil(timeoutMs)) })
  if (text === null) throw new Error(`Retest's selector engine gave no answer to the read ${request.read}.`)
  const answer = parse(schema, JSON.parse(text))
  if (!answer.ok) throw new Error(`Retest's selector engine gave an answer to the read ${request.read} it cannot read: ${answer.issues.map((issue) => `${issue.path} ${issue.message}`).join('; ')}`)
  return answer.value
}

/**
 * The one visible label of the hidden native control `control` finds, as a locator, which matches nothing when the
 * control has no such label.
 *
 * @example await labelOf(page.getByTestId('newsletter')).click()
 */
export function labelOf(control: Locator): Locator {
  return ownPartIn(control, actionEngineName, actionPart({ find: 'label' }))
}

/**
 * The part that asks the action engine one read, or for a control's label: the request as JSON, percent-encoded with
 * the characters `encodeURIComponent` leaves as they are written as codes too, so a select option's own quote reaches
 * the engine as `%27` and never as a quote Playwright's splitter reads. The engine decodes it with `decodeURIComponent`.
 *
 * @example actionPart({ read: 'selection', choices: ["Ada's"] }) // 'retest-action-3f9c…=%7B%22read%22…Ada%27s…'
 */
export function actionPart(request: ActionRead | { readonly find: 'label' } | { readonly note: 'line'; readonly query: string; readonly index: number }): string {
  const body = encodeURIComponent(JSON.stringify(request)).replace(/[!'()*~]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`)
  return ownPart(actionEngineName, body)
}
