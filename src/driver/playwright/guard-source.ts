// The guard on input as page source, built on the route probe A1 measured (DECISIONS.md D27): an init script puts the
// guard into every document and frame before the page's own scripts, in the page's own world, and exposes nothing
// there. Retest reaches it only from Playwright's own world, through a finder registered with `contentScript: true`,
// by two events whose names are made fresh in this process and written nowhere a page can read them.
//
// The page shares the guard's world, so the guard takes every browser function it calls before any page script runs
// and calls each through `Reflect.apply`; what it answers is an object with no prototype, so no `toJSON` the page adds
// runs on it. The guard never tells the text that is typed: it reads no `data`, reads a key's name only to compare it with
// the modifiers a pointer action holds, such as Shift for a Shift-click (lane D3), and reads a filled field's content only
// to compare it, at each input event, with what the field held when the fill was armed. It answers whether the field
// changed, never what it holds or how long that is (lane E).
//
// Retest compiles without the DOM's types, so the page's code is text.

/** The two event names of one process's bridge: the request the finder sends, and the guard's reply. */
export type BridgeNames = { readonly request: string; readonly reply: string; readonly report: string }

/** Takes the browser functions the guard needs, before any page script can change them. */
const captureSource = String.raw`function capturePrimordials() {
  const describeOwn = Object.getOwnPropertyDescriptor
  const getter = (prototype, name) => {
    const descriptor = describeOwn(prototype, name)
    return descriptor === undefined ? undefined : descriptor.get
  }
  const navigationApi = typeof navigation === 'object' && navigation !== null
    && typeof NavigateEvent === 'function' && typeof NavigationDestination === 'function'
  return {
    apply: Reflect.apply,
    create: Object.create,
    hasOwn: Object.hasOwn,
    getPrototypeOf: Object.getPrototypeOf,
    parse: JSON.parse,
    stringify: JSON.stringify,
    isArray: Array.isArray,
    random: Math.random,
    numberToString: Number.prototype.toString,
    slice: String.prototype.slice,
    charCodeAt: String.prototype.charCodeAt,
    toLowerCase: String.prototype.toLowerCase,
    addEventListener: EventTarget.prototype.addEventListener,
    removeEventListener: EventTarget.prototype.removeEventListener,
    dispatchEvent: EventTarget.prototype.dispatchEvent,
    preventDefault: Event.prototype.preventDefault,
    stopImmediatePropagation: Event.prototype.stopImmediatePropagation,
    composedPath: Event.prototype.composedPath,
    eventType: getter(Event.prototype, 'type'),
    keyName: getter(KeyboardEvent.prototype, 'key'),
    eventTarget: getter(Event.prototype, 'target'),
    cancelable: getter(Event.prototype, 'cancelable'),
    defaultPrevented: getter(Event.prototype, 'defaultPrevented'),
    clientX: getter(MouseEvent.prototype, 'clientX'),
    clientY: getter(MouseEvent.prototype, 'clientY'),
    inputEventPrototype: InputEvent.prototype,
    activeElement: getter(Document.prototype, 'activeElement'),
    shadowActiveElement: getter(ShadowRoot.prototype, 'activeElement'),
    shadowRoot: getter(Element.prototype, 'shadowRoot'),
    hasFocus: Document.prototype.hasFocus,
    title: getter(Document.prototype, 'title'),
    documentElement: getter(Document.prototype, 'documentElement'),
    isConnected: getter(Node.prototype, 'isConnected'),
    nodeType: getter(Node.prototype, 'nodeType'),
    parentNode: getter(Node.prototype, 'parentNode'),
    parentElement: getter(Node.prototype, 'parentElement'),
    shadowHost: getter(ShadowRoot.prototype, 'host'),
    shadowRootPrototype: ShadowRoot.prototype,
    assignedSlot: getter(Element.prototype, 'assignedSlot'),
    localName: getter(Element.prototype, 'localName'),
    getAttribute: Element.prototype.getAttribute,
    hasAttribute: Element.prototype.hasAttribute,
    matches: Element.prototype.matches,
    closest: Element.prototype.closest,
    boundingBox: Element.prototype.getBoundingClientRect,
    rectLeft: getter(DOMRectReadOnly.prototype, 'left'),
    rectRight: getter(DOMRectReadOnly.prototype, 'right'),
    rectTop: getter(DOMRectReadOnly.prototype, 'top'),
    rectBottom: getter(DOMRectReadOnly.prototype, 'bottom'),
    isContentEditable: getter(HTMLElement.prototype, 'isContentEditable'),
    focus: HTMLElement.prototype.focus,
    blur: HTMLElement.prototype.blur,
    inputPrototype: HTMLInputElement.prototype,
    textAreaPrototype: HTMLTextAreaElement.prototype,
    labelPrototype: HTMLLabelElement.prototype,
    // A field's content as the browser holds it, whatever value a page defines on the field or its own prototype.
    inputValue: getter(HTMLInputElement.prototype, 'value'),
    textAreaValue: getter(HTMLTextAreaElement.prototype, 'value'),
    nodeText: getter(Node.prototype, 'textContent'),
    inputSelect: HTMLInputElement.prototype.select,
    textAreaSelect: HTMLTextAreaElement.prototype.select,
    inputType: getter(HTMLInputElement.prototype, 'type'),
    labelControl: getter(HTMLLabelElement.prototype, 'control'),
    selectPrototype: HTMLSelectElement.prototype,
    selectedOptions: getter(HTMLSelectElement.prototype, 'selectedOptions'),
    collectionLength: getter(HTMLCollection.prototype, 'length'),
    collectionItem: HTMLCollection.prototype.item,
    optionLabel: getter(HTMLOptionElement.prototype, 'label'),
    consoleObject: console,
    consoleDebug: console.debug,
    inputReadOnly: getter(HTMLInputElement.prototype, 'readOnly'),
    textAreaReadOnly: getter(HTMLTextAreaElement.prototype, 'readOnly'),
    getSelection: window.getSelection,
    selectAllChildren: Selection.prototype.selectAllChildren,
    customEventDetail: getter(CustomEvent.prototype, 'detail'),
    CustomEventConstructor: CustomEvent,
    MutationObserverConstructor: MutationObserver,
    observe: MutationObserver.prototype.observe,
    URLConstructor: URL,
    urlOrigin: getter(URL.prototype, 'origin'),
    urlHref: getter(URL.prototype, 'href'),
    urlProtocol: getter(URL.prototype, 'protocol'),
    baseURI: getter(Node.prototype, 'baseURI'),
    // A form submission the page plans as a click or a key submits its form, before it begins the navigation (lane G1).
    submitter: typeof SubmitEvent === 'function' ? getter(SubmitEvent.prototype, 'submitter') : undefined,
    formAction: getter(HTMLFormElement.prototype, 'action'),
    formMethod: getter(HTMLFormElement.prototype, 'method'),
    formTarget: getter(HTMLFormElement.prototype, 'target'),
    navigation: navigationApi ? navigation : null,
    destination: navigationApi ? getter(NavigateEvent.prototype, 'destination') : undefined,
    destinationUrl: navigationApi ? getter(NavigationDestination.prototype, 'url') : undefined,
    sameDocument: navigationApi ? getter(NavigationDestination.prototype, 'sameDocument') : undefined,
    // Review 3, finding 12: a navigation the page's own code takes over stays in its document, and a download opens none.
    currentEntry: navigationApi ? getter(Navigation.prototype, 'currentEntry') : undefined,
    entryId: navigationApi && typeof NavigationHistoryEntry === 'function' ? getter(NavigationHistoryEntry.prototype, 'id') : undefined,
    transition: navigationApi ? getter(Navigation.prototype, 'transition') : undefined,
    downloadRequest: navigationApi ? getter(NavigateEvent.prototype, 'downloadRequest') : undefined,
    window,
    // The window's document as it is now. On Firefox a frame of the page's own origin keeps the window of its first,
    // empty document, and Playwright runs no init script for the document that replaces it, so the guard made for the
    // empty document is the frame's guard and must read the document the window holds when it is asked (lane G5). A
    // window window.open opened keeps it on WebKit too, where the init script runs again and makes no second guard.
    // The window's document is an own accessor of every window, which no page can redefine.
    windowDocument: getter(window, 'document'),
    document,
    location,
  }
}`

/**
 * Makes the guard of one document from the functions `capturePrimordials` took. It listens on the window in the capture
 * phase, where an event arrives before any listener the page added. Armed for one element, an event of the armed
 * action that would land on another element is stopped before any later listener hears it, and counted. A press is
 * judged at its start: one that starts on another element is stopped whole. Typing that arrives while nothing is armed
 * for it is stopped and noted: it was meant for a document this one replaced, or for an element outside it. On Firefox
 * text arrives as a composition whose start cannot be cancelled, so the guard moves the focus away from the wrong field
 * there, and Firefox then inserts nothing. An arming bound to origins holds its document until the text has arrived,
 * and an arming that stopped input holds it until Retest has read what it stopped. `document.open()` erases every
 * listener of the window; the guard notices, counts it, and listens again. `command(json, target)` runs one command.
 */
const guardSource = String.raw`function createGuard(P, reportName, shareable) {
  // Strict mode keeps every function of the guard off a stack a page can read: V8 hands a page that asks for them
  // (Error.prepareStackTrace and getFunction) only the functions of frames that are not strict.
  'use strict'
  // Lane D9: in a browser launched for a raw test, typing nothing armed goes on once the browser is shared with the
  // test's process, since it is the test's own typing through Playwright. Until then it is stopped as anywhere else.
  let straysPass = false
  const apply = P.apply
  const blank = () => P.create(null)
  const currentDocument = () => (P.windowDocument === undefined ? P.document : apply(P.windowDocument, P.window, []))
  const field = (object, name) => (object !== null && typeof object === 'object' && P.hasOwn(object, name) ? object[name] : undefined)
  // An answer is an object with no prototype, so JSON.stringify finds no toJSON the page put on Object.prototype.
  const make = (entries) => {
    const out = blank()
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index]
      out[entry[0]] = entry[1]
    }
    return out
  }
  const has = (list, value) => {
    for (let index = 0; index < list.length; index += 1) if (list[index] === value) return true
    return false
  }
  const typing = ['keydown', 'keypress', 'beforeinput', 'input', 'keyup', 'compositionstart', 'compositionupdate', 'compositionend']
  // Text has reached a field once its beforeinput or input does; a composition's start comes before the text, on Firefox.
  const textEvents = ['beforeinput', 'input']
  const moves = ['pointermove', 'mousemove']
  const clicking = ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click', 'auxclick', 'dblclick', 'contextmenu', 'pointermove', 'mousemove']
  const tapping = ['pointerdown', 'touchstart', 'pointerup', 'touchend', 'touchcancel', 'mousedown', 'mouseup', 'click', 'pointermove', 'mousemove']
  const hovering = ['pointermove', 'mousemove']
  const dragging = ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click', 'dragstart', 'dragenter', 'dragover', 'drop']
  const listened = ['change', 'dragstart', 'dragenter', 'dragover', 'drop', 'keydown', 'keypress', 'beforeinput', 'input', 'keyup', 'compositionstart', 'compositionupdate', 'compositionend', 'pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click', 'auxclick', 'dblclick', 'contextmenu', 'touchstart', 'touchend', 'touchcancel', 'pointermove', 'mousemove']
  const fieldTypes = ['text', 'search', 'email', 'url', 'tel', 'password', 'number']
  const idOf = () => apply(P.slice, apply(P.numberToString, P.random(), [36]), [2])
  const documentId = 'd' + idOf() + idOf()
  const isNode = (value) => {
    if (value === null || typeof value !== 'object') return false
    try {
      apply(P.isConnected, value, [])
      return true
    } catch (error) {
      return false
    }
  }
  const isElement = (value) => {
    if (!isNode(value)) return false
    try {
      return apply(P.nodeType, value, []) === 1
    } catch (error) {
      return false
    }
  }
  const isShadowRoot = (value) => {
    try {
      let prototype = P.getPrototypeOf(value)
      while (prototype !== null) {
        if (prototype === P.shadowRootPrototype) return true
        prototype = P.getPrototypeOf(prototype)
      }
    } catch (error) {}
    return false
  }
  const isA = (value, wanted) => {
    try {
      let prototype = P.getPrototypeOf(value)
      while (prototype !== null) {
        if (prototype === wanted) return true
        prototype = P.getPrototypeOf(prototype)
      }
    } catch (error) {}
    return false
  }
  const isInputEvent = (event) => isA(event, P.inputEventPrototype) || 'inputType' in event
  const isTyping = (event, type) =>
    type === 'keydown' || type === 'keypress' || type === 'keyup' || type === 'beforeinput' || type === 'compositionstart' || type === 'compositionupdate' || type === 'compositionend' || (type === 'input' && isInputEvent(event))
  // The parent of a node across a shadow root's boundary, and through the slot it is shown in, as Playwright's own
  // hit check walks it.
  const upFrom = (node) => {
    try {
      const slot = isElement(node) ? apply(P.assignedSlot, node, []) : null
      if (slot !== null && slot !== undefined) return slot
      const element = apply(P.parentElement, node, [])
      if (element !== null) return element
      const parent = apply(P.parentNode, node, [])
      return parent !== null && isShadowRoot(parent) ? apply(P.shadowHost, parent, []) : null
    } catch (error) {
      return null
    }
  }
  const inside = (element, node) => {
    let current = node
    for (let steps = 0; current !== null && current !== undefined && steps < 10000; steps += 1) {
      if (current === element) return true
      current = upFrom(current)
    }
    return false
  }
  // What a press must land on, as Playwright's own check reads it: a field itself, anything else its closest button
  // or link.
  const hitTargetOf = (element) => {
    try {
      if (apply(P.matches, element, ['input, textarea, select']) || apply(P.isContentEditable, element, []) === true) return element
      const closest = apply(P.closest, element, ['button, [role=button], a, [role=link]'])
      return closest === null ? element : closest
    } catch (error) {
      return element
    }
  }
  const withinBox = (element, event) => {
    try {
      const box = apply(P.boundingBox, element, [])
      const x = apply(P.clientX, event, [])
      const y = apply(P.clientY, event, [])
      return x >= apply(P.rectLeft, box, []) && x <= apply(P.rectRight, box, []) && y >= apply(P.rectTop, box, []) && y <= apply(P.rectBottom, box, [])
    } catch (error) {
      return false
    }
  }
  const describe = (node) => {
    if (node === null || node === undefined) return 'nothing'
    if (node === P.window) return 'the page'
    if (!isElement(node)) return 'the page'
    try {
      let text = '<' + apply(P.localName, node, [])
      const names = ['id', 'class', 'data-testid']
      for (let index = 0; index < names.length; index += 1) {
        const value = apply(P.getAttribute, node, [names[index]])
        if (value !== null) text += ' ' + names[index] + '="' + value + '"'
      }
      return text + '>'
    } catch (error) {
      return 'the page'
    }
  }
  const describeField = (element) => {
    try {
      if (isA(element, P.inputPrototype)) return '<input type="' + apply(P.inputType, element, []) + '">'
      return '<' + apply(P.localName, element, []) + '>'
    } catch (error) {
      return 'the element'
    }
  }
  // What a field holds, read through the functions taken before the page's scripts ran: an input's or a textarea's value,
  // or the text of an element a person types into; a label reads its control. Undefined for anything else, or a read the
  // browser refused. Only compared, never told (lane E).
  const contentOf = (element) => {
    try {
      const control = isA(element, P.labelPrototype) ? apply(P.labelControl, element, []) : element
      if (control === null || control === undefined) return undefined
      if (isA(control, P.inputPrototype)) return apply(P.inputValue, control, [])
      if (isA(control, P.textAreaPrototype)) return apply(P.textAreaValue, control, [])
      if (apply(P.isContentEditable, control, []) === true) return apply(P.nodeText, control, [])
    } catch (error) {}
    return undefined
  }
  // How a filled field stood at its input events, read at each before any listener of the page: changed from what it held
  // when armed (the browser put the text in), unchanged (it took none of it, as a field of maxlength 0 does on Firefox and
  // WebKit, which still tell of an input), or unknown where its content cannot be read. Once changed it stays so.
  const inputChangeOf = (armed) => {
    if (armed.inputChange === 'changed') return 'changed'
    const now = contentOf(armed.element)
    if (now === undefined || armed.contentAtArm === undefined) return 'unknown'
    return now === armed.contentAtArm ? 'unchanged' : 'changed'
  }
  const kindOf = (element) => {
    try {
      if (isA(element, P.textAreaPrototype)) return 'multi-line'
      if (isA(element, P.inputPrototype)) return has(fieldTypes, apply(P.inputType, element, [])) ? 'one-line' : 'other'
      return apply(P.isContentEditable, element, []) === true ? 'multi-line' : 'other'
    } catch (error) {
      return 'other'
    }
  }
  const originOf = (url) => {
    try {
      return apply(P.urlOrigin, new P.URLConstructor(url), [])
    } catch (error) {
      return 'null'
    }
  }
  const targetOf = (event) => {
    try {
      const path = apply(P.composedPath, event, [])
      if (path.length > 0) return path[0]
    } catch (error) {}
    return apply(P.eventTarget, event, [])
  }
  const deepActive = () => {
    let active = apply(P.activeElement, currentDocument(), [])
    for (let steps = 0; active !== null && steps < 100; steps += 1) {
      const root = apply(P.shadowRoot, active, [])
      if (root === null) break
      const inner = apply(P.shadowActiveElement, root, [])
      if (inner === null) break
      active = inner
    }
    return active
  }
  const cut = (text, limit) => {
    if (text.length <= limit) return text
    const code = apply(P.charCodeAt, text, [limit - 1])
    return apply(P.slice, text, [0, code >= 0xd800 && code <= 0xdbff ? limit - 1 : limit])
  }
  const stop = (event) => {
    apply(P.preventDefault, event, [])
    apply(P.stopImmediatePropagation, event, [])
  }
  // Text inserted as a composition starts with compositionstart, which cannot be cancelled. Moving the focus away from
  // the wrong field there is the guard's one way to keep such text out of it.
  const blurIfComposing = (type, target) => {
    if (type !== 'compositionstart' || !isElement(target)) return
    try {
      apply(P.blur, target, [])
    } catch (error) {}
  }
  const listenerOptions = () => {
    const options = blank()
    options.capture = true
    options.passive = false
    return options
  }
  const state = { armed: null, stray: null, strayCount: 0, erased: 0, sentinel: 'retest-guard-' + idOf() + idOf(), sentinelHeard: false, downs: [], unloads: 0 }
  // A close on WebKit asks how many beforeunload events the window has dispatched (page-events-popups.ts). The guard
  // listens for them only from that first ask, since a beforeunload listener keeps a page out of Firefox's back-forward
  // cache.
  let unloadsCounted = false
  const onBeforeUnload = (event) => {
    if (event.isTrusted === true) state.unloads += 1
  }
  // The first event another element took is the one a failure names, except that a press another element took names
  // the press, even after a move it took first: a cover the pointer brought up takes the move on its way, then the press.
  const intercept = (armed, type, target) => {
    const moved = armed.intercepted !== null && has(moves, field(armed.intercepted, 'event'))
    if (armed.intercepted === null || (moved && !has(moves, type) && armed.action !== 'hover')) armed.intercepted = make([['event', type], ['by', describe(target)]])
  }
  const onTyping = (armed, event, type, target) => {
    if (armed.leaving !== null || armed.decided === 'stopped') {
      stop(event)
      blurIfComposing(type, target)
      armed.stopped += 1
      return
    }
    if (armed.decided === 'reached') return
    if (armed.whole || inside(armed.element, target)) {
      if (type === 'keydown' || type === armed.keyEvent) armed.keyReached = true
      if (has(textEvents, type)) armed.textReached = true
      // One input per character of text typed key by key (lane R3).
      if (type === 'input') armed.inputs += 1
      if (type === 'input' && armed.action === 'fill') armed.inputChange = inputChangeOf(armed)
      // A page that moved the caret since the field was selected would otherwise keep part of what it held.
      if (armed.select && type === 'beforeinput' && apply(P.cancelable, event, []) === true) selectAll(armed.element)
    } else {
      stop(event)
      blurIfComposing(type, target)
      armed.stopped += 1
      intercept(armed, type, target)
    }
    if (armed.decides !== null && type === armed.decides) armed.decided = armed.intercepted === null ? 'reached' : 'stopped'
  }
  // A drag (lane B2): its press must start on the source, and its release, or the drop of an HTML drag, must land on the
  // target Retest aimed it at. One that would land elsewhere is stopped, so the page hears no drop there. The guard hears
  // the page begin an HTML drag before any listener of the page can stop its dragstart from going further.
  const onDrag = (armed, event, type, target) => {
    if (type === 'dragstart') {
      armed.dragEvent = event
      return
    }
    // The drag events a page answers on its way to the drop: one at the target is a drag that reached it.
    if (type === 'dragenter' || type === 'dragover') {
      if (armed.dropTarget !== null && inside(armed.dropTarget, target)) armed.dragReached = true
      return
    }
    const starts = type === 'pointerdown' || (type === 'mousedown' && !armed.pressOpen)
    if (starts) {
      armed.pressOpen = true
      if (inside(armed.hitTarget, target)) {
        armed.press = 'reached'
        armed.pressesReached += 1
        return
      }
      armed.press = 'stopped'
      armed.pressesStopped += 1
      stop(event)
      armed.stopped += 1
      intercept(armed, type, target)
      return
    }
    if (armed.press === 'stopped') {
      stop(event)
      armed.stopped += 1
      return
    }
    // The click a press and its release make goes with them: stopped after a release the guard stopped, let be otherwise.
    if (type === 'click') {
      if (armed.partial !== null) {
        stop(event)
        armed.stopped += 1
      }
      return
    }
    // Only the release and the drop land somewhere; the mousedown that follows a pointerdown is the same press.
    const lands = type === 'pointerup' || type === 'mouseup' || type === 'drop'
    // A release that lets a drag go once its time ran out lands nowhere the page may take as a drop.
    if (lands && armed.cancel) {
      stop(event)
      armed.stopped += 1
      if (armed.partial === null) armed.partial = make([['event', type], ['by', describe(target)]])
      return
    }
    if (!lands || armed.dropTarget === null) return
    if (inside(armed.dropTarget, target)) {
      // An HTML drag reaches its target by its drop; a drag by the mouse alone, or one whose dragstart the page
      // cancelled, by its release.
      const html = armed.dragEvent !== null && apply(P.defaultPrevented, armed.dragEvent, []) !== true
      if (type === 'drop' || !html) armed.dropReached = true
      return
    }
    stop(event)
    armed.stopped += 1
    if (armed.partial === null) armed.partial = make([['event', type], ['by', describe(target)]])
  }
  const onPointer = (armed, event, type, target) => {
    if (armed.action === 'drag') return onDrag(armed, event, type, target)
    if (has(moves, type)) {
      // A move outside the element's box is not this action's: the pointer on its way, or the page scrolling under it.
      if (!withinBox(armed.element, event)) return
      if (inside(armed.hitTarget, target)) {
        armed.moveReached = true
        return
      }
      stop(event)
      armed.stopped += 1
      armed.movesStopped += 1
      intercept(armed, type, target)
      return
    }
    const starts = type === 'pointerdown' || ((type === 'touchstart' || type === 'mousedown') && !armed.pressOpen)
    // A press at a point of the page names no element: every press the page's own document hears reaches it.
    if (starts) {
      armed.pressOpen = true
      if (armed.whole || inside(armed.hitTarget, target)) {
        armed.press = 'reached'
        armed.pressesReached += 1
        return
      }
      armed.press = 'stopped'
      armed.pressesStopped += 1
      stop(event)
      armed.stopped += 1
      intercept(armed, type, target)
      return
    }
    if (type === 'click') armed.pressOpen = false
    // A click a label took passes on to its own control, as the browser's own behaviour for a label (lane B2).
    if (type === 'click' && armed.press === 'reached' && apply(P.localName, armed.hitTarget, []) === 'label' && apply(P.labelControl, armed.hitTarget, []) === target) return
    if (armed.press === 'stopped') {
      stop(event)
      armed.stopped += 1
      return
    }
    if (armed.whole || inside(armed.hitTarget, target)) return
    stop(event)
    armed.stopped += 1
    if (armed.press === null) intercept(armed, type, target)
    else if (armed.partial === null) armed.partial = make([['event', type], ['by', describe(target)]])
  }
  // A select armed with a report name tells Retest's own process the options it holds at each of its own input and
  // change events, as one console message under that name, which no page script can know. The message reaches Retest
  // even when the select's change sends the page on to another document before any read could ask (lane B2).
  const reportChoice = (armed, type, event) => {
    // The window and the select itself can both hear one event; it is told once.
    if (armed.reportedEvent === event) return
    armed.reportedEvent = event
    try {
      if (!isA(armed.element, P.selectPrototype)) return
      const options = apply(P.selectedOptions, armed.element, [])
      const count = apply(P.collectionLength, options, [])
      let labels = '['
      for (let index = 0; index < count; index += 1) labels += (index === 0 ? '' : ',') + P.stringify(apply(P.optionLabel, apply(P.collectionItem, options, [index]), []))
      apply(P.consoleDebug, P.consoleObject, [reportName + armed.report + ':' + type + ':' + labels + ']'])
    } catch (error) {}
  }
  // A select inside a shadow root keeps its change event inside that root, where the window never hears it, so a select
  // armed with a report name is listened to on itself too, always with this one listener, which the browser adds once.
  const onChoice = (event) => {
    if (event.isTrusted !== true) return
    const armed = state.armed
    if (armed === null || armed.report === null || targetOf(event) !== armed.element) return
    reportChoice(armed, apply(P.eventType, event, []), event)
  }
  // The keys this document heard go down and not yet up, so the release of a key pressed in the document before it is
  // told apart from a key that went astray.
  const heardDown = (type, event) => {
    if (type !== 'keydown' && type !== 'keyup') return false
    const key = apply(P.keyName, event, [])
    const heard = has(state.downs, key)
    if (type === 'keydown' && !heard) state.downs[state.downs.length] = key
    if (type === 'keyup' && heard) {
      const left = []
      for (let index = 0; index < state.downs.length; index += 1) if (state.downs[index] !== key) left[left.length] = state.downs[index]
      state.downs = left
    }
    return heard
  }
  const onEvent = (event) => {
    if (event.isTrusted !== true) return
    const type = apply(P.eventType, event, [])
    const target = targetOf(event)
    const pressedHere = heardDown(type, event)
    const armed = state.armed
    if (armed !== null && armed.report !== null && (type === 'input' || type === 'change') && target === armed.element) reportChoice(armed, type, event)
    // A modifier a pointer action holds goes down and up as a key of its own, where the focus is, as a person's does.
    if (armed !== null && armed.held !== null && (type === 'keydown' || type === 'keyup') && has(armed.held, apply(P.keyName, event, []))) return
    if (armed === null || !has(armed.events, type)) {
      if (!isTyping(event, type) || straysPass === true) return
      stop(event)
      blurIfComposing(type, target)
      // A release whose key went down in the document before this one, as a key that submits a form opens this one before
      // its release (conformance F9.1 on WebKit), carries no text: the key reached what it was sent to there.
      if (type === 'keyup' && !pressedHere) return
      state.strayCount += 1
      if (state.stray === null) state.stray = make([['event', type], ['by', describe(target)], ['origin', P.location.origin]])
      return
    }
    if (armed.typing) onTyping(armed, event, type, target)
    else onPointer(armed, event, type, target)
  }
  // A fill bound to origins holds its document until its text has arrived, and an arming that stopped input holds it
  // until Retest has read what it stopped, so that answer is never lost with the document.
  const onNavigate = (event) => {
    let url = ''
    try {
      const destination = apply(P.destination, event, [])
      if (apply(P.sameDocument, destination, []) === true) return
      url = apply(P.destinationUrl, destination, [])
    } catch (error) {
      return
    }
    const armed = state.armed
    if (armed === null) return
    // The first navigation to another document the page begins while the guard is armed, which Retest learns of here
    // before the browser tells of its request; the verdict names it unless a later listener prevented it.
    if (armed.navigated === null) {
      armed.navigated = event
      armed.navigatedTo = url
      armed.navigatedFrom = entryId()
    }
    // Text typed key by key is in once the field heard every character, one input each (lane R3); any other text once
    // its first text event arrived, which carries it whole.
    const textIn = armed.texts > 1 ? armed.inputs >= armed.texts : armed.textReached
    const holding = armed.stopped > 0 || (armed.origins !== null && !textIn)
    if (!holding) return
    const cancelable = apply(P.cancelable, event, [])
    apply(P.preventDefault, event, [])
    if (armed.leaving === null) armed.leaving = make([['origin', originOf(url)], ['held', cancelable && apply(P.defaultPrevented, event, []) === true]])
  }
  // The id of the history entry the page is on, or null where it cannot be read.
  const entryId = () => {
    if (P.currentEntry === undefined || P.entryId === undefined) return null
    try {
      const entry = apply(P.currentEntry, P.navigation, [])
      return entry === null ? null : apply(P.entryId, entry, [])
    } catch (error) {
      return null
    }
  }
  // Whether the navigation the armed guard heard sets off for another document (review 3, finding 12): not when a later
  // listener prevented it, not a download, and not one the page's own code took over, which moves the page to a new
  // entry of this document or is still running as the navigation's transition.
  const leftForAnother = (armed) => {
    const event = armed.navigated
    if (event === null || apply(P.defaultPrevented, event, []) === true) return false
    try {
      if (P.downloadRequest !== undefined && apply(P.downloadRequest, event, []) !== null) return false
      if (P.transition !== undefined && apply(P.transition, P.navigation, []) !== null) return false
    } catch (error) {}
    return armed.navigatedFrom === null || entryId() === armed.navigatedFrom
  }
  // A click or a key that submits a form plans the form's navigation as it lands, and the browser begins it in a later
  // task, which can come after Retest has read the verdict: then the look after the action read the document the frame
  // was leaving (browser-leaving-page on macOS, lane G1). So the first submission while armed that sets off this window
  // for another document is heard here, and the verdict names it unless a listener prevented it or a navigation the
  // page did begin says otherwise. A submission to another window, a dialog's form or a script address leaves this one.
  const onSubmit = (event) => {
    const armed = state.armed
    if (armed === null || armed.submitted !== null) return
    try {
      const form = apply(P.eventTarget, event, [])
      if (!isElement(form) || apply(P.localName, form, []) !== 'form') return
      const submitter = P.submitter === undefined ? null : apply(P.submitter, event, [])
      const said = (name) => (isElement(submitter) && apply(P.hasAttribute, submitter, [name]) ? apply(P.getAttribute, submitter, [name]) : null)
      const lower = (text) => apply(P.toLowerCase, typeof text === 'string' ? text : '', [])
      if (lower(said('formmethod') ?? apply(P.formMethod, form, [])) === 'dialog') return
      const target = lower(said('formtarget') ?? apply(P.formTarget, form, []))
      // The parent of a window at the top is the window itself; a page can replace window.parent, never window.top.
      const own = target === '' || target === '_self' || ((target === '_top' || target === '_parent') && P.window.top === P.window)
      if (!own) return
      const action = said('formaction')
      const url = action === null ? apply(P.formAction, form, []) : apply(P.urlHref, new P.URLConstructor(action, apply(P.baseURI, currentDocument(), [])), [])
      if (apply(P.urlProtocol, new P.URLConstructor(url), []) === 'javascript:') return
      armed.submitted = event
      armed.submittedTo = url
    } catch (error) {}
  }
  // Where the armed action sent this window: the navigation the page began, when it began one, else the submission it
  // planned, neither prevented by a listener.
  const sentTo = (armed) => {
    if (armed.navigated !== null) return leftForAnother(armed) ? armed.navigatedTo : null
    if (armed.submitted === null || apply(P.defaultPrevented, armed.submitted, []) === true) return null
    return armed.submittedTo
  }
  const onSentinel = () => {
    state.sentinelHeard = true
  }
  const listen = () => {
    for (let index = 0; index < listened.length; index += 1) apply(P.addEventListener, P.window, [listened[index], onEvent, listenerOptions()])
    apply(P.addEventListener, P.window, ['submit', onSubmit, listenerOptions()])
    apply(P.addEventListener, P.window, [state.sentinel, onSentinel, listenerOptions()])
    if (unloadsCounted) apply(P.addEventListener, P.window, ['beforeunload', onBeforeUnload, listenerOptions()])
  }
  const listening = () => {
    state.sentinelHeard = false
    apply(P.dispatchEvent, P.window, [new P.CustomEventConstructor(state.sentinel)])
    return state.sentinelHeard
  }
  // document.open() erases every listener of the window and the document, in every world. It keeps this one.
  // The document the observer below watches, which follows the window's document (lane G5).
  let watched = null
  const keepListening = () => {
    watchDocument()
    if (listening()) return
    state.erased += 1
    listen()
  }
  const observerOptions = blank()
  observerOptions.childList = true
  const observer = new P.MutationObserverConstructor(keepListening)
  const watchDocument = () => {
    const current = currentDocument()
    if (current === watched) return
    watched = current
    apply(P.observe, observer, [current, observerOptions])
  }
  listen()
  if (P.navigation !== null) apply(P.addEventListener, P.navigation, ['navigate', onNavigate, listenerOptions()])
  watchDocument()
  apply(P.addEventListener, P.window, ['DOMContentLoaded', watchDocument, listenerOptions()])

  const selectAll = (element) => {
    try {
      if (isA(element, P.inputPrototype)) return apply(P.inputSelect, element, [])
      if (isA(element, P.textAreaPrototype)) return apply(P.textAreaSelect, element, [])
      const selection = apply(P.getSelection, P.window, [])
      if (selection !== null) apply(P.selectAllChildren, selection, [element])
    } catch (error) {}
  }
  const readOnly = (element) => {
    try {
      if (isA(element, P.inputPrototype)) return apply(P.inputReadOnly, element, []) === true
      if (isA(element, P.textAreaPrototype)) return apply(P.textAreaReadOnly, element, []) === true
    } catch (error) {}
    return false
  }
  const settle = () => {
    state.armed = null
  }
  const strayAnswer = () => {
    const stray = state.stray
    const count = state.strayCount
    state.stray = null
    state.strayCount = 0
    return make([['stray', stray], ['strayCount', count]])
  }
  const facts = () => make([['href', P.location.href], ['title', cut(apply(P.title, currentDocument(), []), 65536)]])
  const arm = (request, target) => {
    keepListening()
    const action = field(request, 'action')
    const typingAction = action === 'fill' || action === 'type' || action === 'press'
    const whole = field(request, 'whole') === true
    const element = whole ? currentDocument() : target
    if (whole ? false : !isElement(element)) return make([['status', 'absent']])
    if (field(request, 'secret') === true && state.erased > 0) return make([['status', 'erased'], ['erased', state.erased]])
    if (field(request, 'secret') === true && P.navigation === null) return make([['status', 'unheld']])
    const origin = P.location.origin
    const asked = field(request, 'origins')
    const origins = asked === undefined || asked === null ? null : asked
    if (origins !== null && !has(origins, origin)) return make([['status', 'refused'], ['origin', origin]])
    // A secret typed key by key (lane D3) goes only into a field, as a filled one does (R1).
    if ((action === 'fill' || field(request, 'secret') === true) && field(request, 'focus') === true) {
      const kind = kindOf(element)
      if (kind === 'other') return make([['status', 'not-a-field'], ['field', describeField(element)]])
      if (kind === 'one-line' && field(request, 'multiline') === true) return make([['status', 'one-line'], ['field', describeField(element)]])
      if (readOnly(element)) return make([['status', 'read-only'], ['field', describeField(element)]])
    }
    settle()
    const armed = {
      element,
      whole,
      hitTarget: typingAction || whole ? element : hitTargetOf(element),
      typing: typingAction,
      events: action === 'click' ? clicking : action === 'tap' ? tapping : action === 'hover' ? hovering : action === 'drag' ? dragging : typing,
      action,
      dropTarget: null,
      dragEvent: null,
      dropReached: false,
      dragReached: false,
      // A key let up alone, as keyboard.up() lets it (lane D3), is judged by its keyup; every other key by its keydown.
      keyEvent: field(request, 'keyEvent') === 'keyup' ? 'keyup' : 'keydown',
      decides: action === 'press' ? (field(request, 'keyEvent') === 'keyup' ? 'keyup' : 'keydown') : null,
      select: action === 'fill',
      origins,
      leaving: null,
      decided: null,
      keyReached: false,
      textReached: false,
      intercepted: null,
      partial: null,
      press: null,
      pressOpen: false,
      pressesReached: 0,
      pressesStopped: 0,
      moveReached: false,
      movesStopped: 0,
      stopped: 0,
      erasedAtArm: state.erased,
      navigated: null,
      navigatedTo: null,
      navigatedFrom: null,
      submitted: null,
      submittedTo: null,
      texts: typeof field(request, 'texts') === 'number' ? field(request, 'texts') : 1,
      inputs: 0,
      // What a fill's field held when armed, compared at each input event, and how it stood at them: 'none' until one.
      contentAtArm: action === 'fill' ? contentOf(element) : undefined,
      inputChange: 'none',
      report: typeof field(request, 'report') === 'string' ? field(request, 'report') : null,
      cancel: field(request, 'cancel') === true,
      held: P.isArray(field(request, 'held')) ? field(request, 'held') : null,
      id: idOf() + idOf(),
      reportedEvent: null,
    }
    state.armed = armed
    if (armed.report !== null) {
      apply(P.addEventListener, element, ['input', onChoice, listenerOptions()])
      apply(P.addEventListener, element, ['change', onChoice, listenerOptions()])
    }
    if (typingAction && field(request, 'focus') === true) {
      apply(P.focus, element, [])
      if (action === 'fill') selectAll(element)
      if (armed.leaving !== null) {
        settle()
        return make([['status', 'leaving'], ['origin', field(armed.leaving, 'origin')]])
      }
      const active = deepActive()
      const framed = P.window.top !== P.window
      if (active !== element || (framed && apply(P.hasFocus, currentDocument(), []) !== true)) {
        settle()
        return make([['status', 'unfocused'], ['focus', describe(active)]])
      }
    }
    return make([
      ['status', 'armed'],
      ['documentId', documentId],
      ['arming', armed.id],
      ['origin', origin],
      ['facts', facts()],
      ['erased', state.erased],
      ['held', P.navigation !== null],
    ])
  }
  const verdict = (request) => {
    keepListening()
    if (field(request, 'documentId') !== documentId) return make([['status', 'replaced'], ['documentId', documentId], ['strays', strayAnswer()]])
    const armed = state.armed
    const asked = field(request, 'arming')
    if (armed === null || (typeof asked === 'string' && armed.id !== asked)) return make([['status', 'none'], ['documentId', documentId], ['strays', strayAnswer()]])
    settle()
    return make([
      ['status', 'seen'],
      ['documentId', documentId],
      ['keyReached', armed.keyReached],
      ['textReached', armed.textReached],
      ['inputs', armed.inputs],
      ['inputChange', armed.inputChange],
      ['pressesReached', armed.pressesReached],
      ['pressesStopped', armed.pressesStopped],
      ['moveReached', armed.moveReached],
      ['movesStopped', armed.movesStopped],
      ['stopped', armed.stopped],
      ['intercepted', armed.intercepted],
      ['partial', armed.partial],
      ['leaving', armed.leaving === null ? null : field(armed.leaving, 'origin')],
      ['navigated', sentTo(armed)],
      ['erased', state.erased - armed.erasedAtArm],
      ['dragStarted', armed.dragEvent !== null && apply(P.defaultPrevented, armed.dragEvent, []) !== true],
      // A drag whose press went and which reached its target by no drop, release or drag event: a target that left the
      // page or was covered when the drop came, or an HTML drag the browser carried no further. A target that heard the
      // drag and took no drop is the page's answer, not a miss.
      ['dropMissed', armed.dropTarget !== null && armed.press === 'reached' && !armed.dropReached && !armed.dragReached],
      ['focus', describe(deepActive())],
      ['strays', strayAnswer()],
    ])
  }
  // Just before the text goes, the focus is checked once more: a page that moved it after the arming, in a microtask
  // or a frame of another site, is refused before anything is typed.
  const ready = (request) => {
    keepListening()
    const armed = state.armed
    if (field(request, 'documentId') !== documentId || armed === null) return make([['status', 'absent']])
    if (armed.leaving !== null) {
      settle()
      return make([['status', 'leaving'], ['origin', field(armed.leaving, 'origin')]])
    }
    // Between the characters of text typed key by key (lane R3): a document the page has set off to leave takes no more.
    const between = field(request, 'between') === true
    if (between && leftForAnother(armed)) {
      settle()
      return make([['status', 'leaving'], ['origin', originOf(armed.navigatedTo)]])
    }
    // Keys of the page's keyboard follow the focus, as a person's do, so only an element's typing checks it.
    if (armed.whole) return make([['status', 'ready']])
    const active = deepActive()
    const framed = P.window.top !== P.window
    if (active !== armed.element || (framed && apply(P.hasFocus, currentDocument(), []) !== true)) {
      settle()
      return make([['status', 'unfocused'], ['focus', describe(active)]])
    }
    return make([['status', 'ready']])
  }
  // A drag's target, named by a query of its own once the drag is armed in this document.
  const aim = (target) => {
    const armed = state.armed
    if (armed === null || armed.action !== 'drag' || !isElement(target)) return make([['status', 'absent']])
    armed.dropTarget = target
    return make([['status', 'ready']])
  }
  const command = (json, target) => {
    const request = P.parse(json)
    const op = field(request, 'op')
    let result
    if (op === 'arm') result = arm(request, target)
    else if (op === 'ready') result = ready(request)
    else if (op === 'aim') result = aim(target)
    else if (op === 'verdict') result = verdict(request)
    else if (op === 'stray') result = make([['status', 'stray'], ['documentId', documentId], ['strays', strayAnswer()]])
    else if (op === 'unloads') {
      if (!unloadsCounted) {
        unloadsCounted = true
        apply(P.addEventListener, P.window, ['beforeunload', onBeforeUnload, listenerOptions()])
      }
      result = make([['status', 'unloads'], ['count', state.unloads]])
    }
    else if (op === 'strays-pass' && shareable === true) {
      straysPass = true
      result = make([['status', 'passing']])
    }
    else if (op === 'disarm') {
      // A disarm that names an arming ends that one only, so one sent in the background for a command that ended
      // cannot end the next command's arming (review of phase B, finding 12). The finder's own disarm names none.
      const asked = field(request, 'arming')
      if (typeof asked !== 'string' || (state.armed !== null && state.armed.id === asked)) settle()
      result = make([['status', 'disarmed']])
    } else result = make([['status', 'unknown']])
    return P.stringify(result)
  }
  return { command, targetOf }
}`

/**
 * The init script: makes the guard of each document and frame before its own scripts run, and answers the bridge's
 * request event, which it stops before any other listener can hear it. A document that keeps the window of the empty
 * document before it keeps that document's guard, and the script makes none. It puts nothing on the window. With `shareable`,
 * the browser may be shared with a raw test (lane D9): the guard then takes one more command, `strays-pass`, after which
 * a key or text that reaches the document with nothing armed goes on, since it is the test's own typing, which Retest
 * never arms. Until that command, and in every other browser, such typing is stopped; armed input is guarded as ever.
 */
export function guardInitSource(names: BridgeNames, shareable = false): string {
  return String.raw`(() => {
  'use strict'
  const capture = ${captureSource}
  const createGuard = ${guardSource}
  const P = capture()
  const options = P.create(null)
  options.capture = true
  // One guard to a window. A window keeps the guard of its first, empty document when a document of the same origin
  // replaces that one, and on WebKit, in a window window.open opened, Playwright runs this script again for the new
  // document: a second guard there, never armed, would stop as stray the text the first was armed for, after the first
  // had heard it arrive (lane E). A guard stops every request of the bridge before any later listener hears it, and
  // answers nothing to one that holds no command, so a request this script's own listener does not hear finds a guard
  // there, which stays. Only the bridge's own event can tell: its name is made fresh in each process and written
  // nowhere a page can read, so no page can send it or stop it. Where an event sent to the window reaches no listener
  // yet, as in a popup's first, empty document on Chromium when this script runs, the request tells nothing, so an
  // event of a name no listener has is sent first, and the guard is made unless that one is heard and the request not.
  const heard = (name) => {
    let reached = false
    const onHeard = () => {
      reached = true
    }
    P.apply(P.addEventListener, P.window, [name, onHeard, options])
    P.apply(P.dispatchEvent, P.window, [new P.CustomEventConstructor(name)])
    P.apply(P.removeEventListener, P.window, [name, onHeard, options])
    return reached
  }
  if (heard(${JSON.stringify(`${names.request}-unheard`)}) && !heard(${JSON.stringify(names.request)})) return
  const guard = createGuard(P, ${JSON.stringify(names.report)}, ${shareable ? 'true' : 'false'})
  const onRequest = (event) => {
    P.apply(P.stopImmediatePropagation, event, [])
    const command = P.apply(P.customEventDetail, event, [])
    if (typeof command !== 'string') return
    let answer
    try {
      answer = guard.command(command, guard.targetOf(event))
    } catch (error) {
      answer = '{"status":"failed"}'
    }
    const init = P.create(null)
    init.detail = answer
    P.apply(P.dispatchEvent, P.window, [new P.CustomEventConstructor(${JSON.stringify(names.reply)}, init)])
  }
  // document.open() erases this listener too; adding the same listener again is harmless, so every change to the
  // document's own children adds it again.
  const listen = () => P.apply(P.addEventListener, P.window, [${JSON.stringify(names.request)}, onRequest, options])
  listen()
  // The observer watches the window's document, and moves to the document that replaces it in the same window, as a
  // frame of the page's own origin on Firefox does (lane G5).
  const observerOptions = P.create(null)
  observerOptions.childList = true
  const observer = new P.MutationObserverConstructor(listen)
  let watched = null
  const watch = () => {
    const current = P.windowDocument === undefined ? P.document : P.apply(P.windowDocument, P.window, [])
    if (current === watched) return
    watched = current
    P.apply(P.observe, observer, [current, observerOptions])
  }
  watch()
  P.apply(P.addEventListener, P.window, ['DOMContentLoaded', watch, options])
})()`
}

/**
 * The script that tells the guard of each document opened from now on that typing nothing armed goes on, added to the
 * context of a browser launched for a raw test once it is shared with the test's process (lane D9). It runs after the
 * guard's own init script, as Playwright runs a context's scripts in the order they were added, and sends the guard its
 * command as the finder does, by the bridge's request event, so it puts nothing on the window either. A guard that was
 * not made shareable answers it as a command it does not know, and stays as it was.
 */
export function guardStraysPassSource(names: BridgeNames): string {
  return String.raw`(() => {
  const init = Object.create(null)
  init.detail = '{"op":"strays-pass"}'
  window.dispatchEvent(new CustomEvent(${JSON.stringify(names.request)}, init))
})()`
}

/**
 * The finder's half, which Playwright runs in its own world, out of the page's reach. One query sends one command to
 * the guard of the queried element's document, as an event dispatched on that element, and returns the guard's answer
 * as the text of an element it makes and never attaches. Playwright can ask a finder again for the same query, so each
 * command carries an id, and a repeat for the same element answers as the first did. A second element for one id means
 * the locator matched more than one: that element's document is told to disarm, and the answer says so.
 */
export function guardFinderSource(names: BridgeNames): string {
  return String.raw`(() => {
  const answers = new Map()
  let heard = null
  const onReply = (event) => {
    event.stopImmediatePropagation()
    heard = event.detail
  }
  const decode = (body) => JSON.parse(atob(body.replace(/-/g, '+').replace(/_/g, '/')))
  const ask = (root, command) => {
    window.addEventListener(${JSON.stringify(names.reply)}, onReply, true)
    heard = null
    root.dispatchEvent(new CustomEvent(${JSON.stringify(names.request)}, { detail: JSON.stringify(command), composed: true }))
    return typeof heard === 'string' ? heard : '{"status":"absent"}'
  }
  const holding = (text) => {
    const holder = document.createElement('span')
    holder.textContent = text
    return holder
  }
  const run = (root, body) => {
    const request = decode(body)
    const known = answers.get(request.id)
    if (known !== undefined) {
      const same = known.find((entry) => entry.root === root)
      if (same !== undefined) return same.holder
      ask(root, { op: 'disarm' })
      for (const entry of known) ask(entry.root, { op: 'disarm' })
      const holder = holding('{"status":"ambiguous"}')
      known.push({ root, holder })
      return holder
    }
    const holder = holding(ask(root, request.command))
    answers.set(request.id, [{ root, holder }])
    if (answers.size > 200) answers.delete(answers.keys().next().value)
    return holder
  }
  return { query: (root, body) => run(root, body), queryAll: (root, body) => [run(root, body)] }
})()`
}
