// The guard as source text, the same on every route. Only where it runs differs: in Playwright's utility world (a
// finder with `contentScript`), in a world of Chrome's own protocol, or in the page's own world before its scripts.
//
// Every browser function the guard calls is taken once, when the guard is made, and called through `Reflect.apply`.
// In a world of its own that changes nothing, since the page cannot reach those functions. In the page's own world it
// is what keeps a page that replaces them later from changing what the guard does.
//
// The guard never reads the text that is typed: no `data`, no `key`, no field value.

/** Takes the browser functions the guard needs, in the world it runs in, before any page script can change them there. */
export const captureSource: string = String.raw`function capturePrimordials() {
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
    defineProperty: Object.defineProperty,
    getPrototypeOf: Object.getPrototypeOf,
    hasOwn: Object.hasOwn,
    parse: JSON.parse,
    stringify: JSON.stringify,
    random: Math.random,
    MapConstructor: Map,
    mapGet: Map.prototype.get,
    mapSet: Map.prototype.set,
    addEventListener: EventTarget.prototype.addEventListener,
    dispatchEvent: EventTarget.prototype.dispatchEvent,
    preventDefault: Event.prototype.preventDefault,
    stopImmediatePropagation: Event.prototype.stopImmediatePropagation,
    composedPath: Event.prototype.composedPath,
    eventType: getter(Event.prototype, 'type'),
    eventTarget: getter(Event.prototype, 'target'),
    cancelable: getter(Event.prototype, 'cancelable'),
    defaultPrevented: getter(Event.prototype, 'defaultPrevented'),
    inputEventPrototype: InputEvent.prototype,
    activeElement: getter(Document.prototype, 'activeElement'),
    readyState: getter(Document.prototype, 'readyState'),
    scripts: getter(Document.prototype, 'scripts'),
    documentElement: getter(Document.prototype, 'documentElement'),
    querySelector: Document.prototype.querySelector,
    collectionLength: getter(HTMLCollection.prototype, 'length'),
    contains: Node.prototype.contains,
    isConnected: getter(Node.prototype, 'isConnected'),
    localName: getter(Element.prototype, 'localName'),
    getAttribute: Element.prototype.getAttribute,
    focus: HTMLElement.prototype.focus,
    blur: HTMLElement.prototype.blur,
    select: HTMLInputElement.prototype.select,
    customEventDetail: getter(CustomEvent.prototype, 'detail'),
    MutationObserverConstructor: MutationObserver,
    observe: MutationObserver.prototype.observe,
    CustomEventConstructor: CustomEvent,
    URLConstructor: URL,
    urlOrigin: getter(URL.prototype, 'origin'),
    navigation: navigationApi ? navigation : null,
    destination: navigationApi ? getter(NavigateEvent.prototype, 'destination') : undefined,
    destinationUrl: navigationApi ? getter(NavigationDestination.prototype, 'url') : undefined,
    sameDocument: navigationApi ? getter(NavigationDestination.prototype, 'sameDocument') : undefined,
    window,
    document,
    location,
  }
}`

/**
 * Makes the guard of one document from the functions `captureSource` took. It listens on the window in the capture
 * phase. While an element is armed, an event of the armed action that reaches another element is stopped before any
 * later listener hears it, and noted. While nothing is armed, typing is stopped and noted as stray. A fill armed with
 * origins holds its document: a navigation to another document is cancelled until the text has arrived. A page that
 * erases the window's listeners with `document.open()` is noticed, counted, and the listeners are added again.
 * `command(json)` runs one command and answers with JSON.
 */
export const guardSource: string = String.raw`function createGuard(P) {
  const apply = P.apply
  const blank = () => P.create(null)
  const field = (object, name) => (object !== null && typeof object === 'object' && P.hasOwn(object, name) ? object[name] : undefined)
  const append = (list, value) => {
    const descriptor = blank()
    descriptor.value = value
    descriptor.writable = true
    descriptor.enumerable = true
    descriptor.configurable = true
    P.defineProperty(list, list.length, descriptor)
  }
  const has = (list, value) => {
    for (let index = 0; index < list.length; index += 1) if (list[index] === value) return true
    return false
  }
  // Text inserted as a composition starts with compositionstart, which cannot be cancelled. Moving the focus away from
  // the wrong field there is the guard's one way to keep such text out of it.
  const composition = ['compositionstart', 'compositionupdate', 'compositionend']
  const typing = ['keydown', 'keypress', 'beforeinput', 'input', 'keyup', 'compositionstart', 'compositionupdate', 'compositionend']
  const pointer = ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']
  const listened = ['keydown', 'keypress', 'beforeinput', 'input', 'keyup', 'compositionstart', 'compositionupdate', 'compositionend', 'pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']
  const isNode = (value) => {
    if (value === null || typeof value !== 'object') return false
    try {
      apply(P.isConnected, value, [])
      return true
    } catch (error) {
      return false
    }
  }
  const isInputEvent = (event) => {
    try {
      let prototype = P.getPrototypeOf(event)
      while (prototype !== null) {
        if (prototype === P.inputEventPrototype) return true
        prototype = P.getPrototypeOf(prototype)
      }
    } catch (error) {}
    return 'inputType' in event
  }
  const isTyping = (event, type) =>
    type === 'keydown' || type === 'keypress' || type === 'keyup' || type === 'beforeinput' || has(composition, type) || (type === 'input' && isInputEvent(event))
  const blurIfComposing = (type, target) => {
    if (type !== 'compositionstart' || !isNode(target)) return false
    try {
      apply(P.blur, target, [])
      return true
    } catch (error) {
      return false
    }
  }
  const describe = (node) => {
    if (node === null || node === undefined) return 'nothing'
    if (node === P.window) return 'the window'
    if (!isNode(node)) return 'something else'
    try {
      const name = apply(P.localName, node, [])
      const id = apply(P.getAttribute, node, ['id'])
      return id === null ? '<' + name + '>' : '<' + name + ' id="' + id + '">'
    } catch (error) {
      return 'the document'
    }
  }
  const originOf = (url) => {
    try {
      return apply(P.urlOrigin, new P.URLConstructor(url), [])
    } catch (error) {
      return 'unknown'
    }
  }
  const targetOf = (event) => {
    try {
      const path = apply(P.composedPath, event, [])
      if (path.length > 0) return path[0]
    } catch (error) {}
    return apply(P.eventTarget, event, [])
  }
  const reaches = (element, target) => target === element || (isNode(target) && apply(P.contains, element, [target]))
  const stop = (event) => {
    apply(P.preventDefault, event, [])
    apply(P.stopImmediatePropagation, event, [])
  }
  const listenerOptions = () => {
    const options = blank()
    options.capture = true
    options.passive = false
    return options
  }
  const state = {
    armed: null,
    stray: [],
    strayCount: 0,
    erased: 0,
    commands: 0,
    pings: 0,
    navigations: 0,
    looked: new P.MapConstructor(),
    nextKey: 0,
    sentinel: 'retest-probe-sentinel-' + P.random(),
    sentinelHeard: false,
    installedAt: null,
  }
  const onEvent = (event) => {
    if (event.isTrusted !== true) return
    const type = apply(P.eventType, event, [])
    const target = targetOf(event)
    const armed = state.armed
    if (armed === null || !has(armed.events, type)) {
      if (!isTyping(event, type)) return
      const cancelable = apply(P.cancelable, event, [])
      stop(event)
      const blurred = blurIfComposing(type, target)
      state.strayCount += 1
      if (state.stray.length < 20) append(state.stray, { event: type, by: describe(target), origin: P.location.origin, cancelable, blurred })
      return
    }
    if (armed.leaving !== null || armed.decided === 'stopped') {
      stop(event)
      return
    }
    if (armed.decided === 'reached') return
    if (reaches(armed.element, target)) {
      append(armed.reached, type)
    } else {
      const cancelable = apply(P.cancelable, event, [])
      stop(event)
      if (blurIfComposing(type, target)) armed.blurred += 1
      if (armed.intercepted === null) armed.intercepted = { event: type, by: describe(target), cancelable }
      if (!cancelable) armed.uncancelable += 1
    }
    if (armed.decides !== null && type === armed.decides) armed.decided = armed.intercepted === null ? 'reached' : 'stopped'
  }
  const onNavigate = (event) => {
    state.navigations += 1
    let url = ''
    try {
      const destination = apply(P.destination, event, [])
      if (apply(P.sameDocument, destination, []) === true) return
      url = apply(P.destinationUrl, destination, [])
    } catch (error) {
      return
    }
    const armed = state.armed
    if (armed === null || armed.origins === null) return
    if (has(armed.reached, 'beforeinput') || has(armed.reached, 'input') || has(armed.reached, 'keydown')) return
    const cancelable = apply(P.cancelable, event, [])
    apply(P.preventDefault, event, [])
    if (armed.leaving === null) armed.leaving = { origin: originOf(url), cancelable, prevented: apply(P.defaultPrevented, event, []) }
  }
  const onSentinel = () => {
    state.sentinelHeard = true
  }
  const listen = () => {
    for (let index = 0; index < listened.length; index += 1) apply(P.addEventListener, P.window, [listened[index], onEvent, listenerOptions()])
    apply(P.addEventListener, P.window, [state.sentinel, onSentinel, listenerOptions()])
  }
  const listening = () => {
    state.sentinelHeard = false
    apply(P.dispatchEvent, P.window, [new P.CustomEventConstructor(state.sentinel)])
    return state.sentinelHeard
  }
  // document.open() erases every listener of the window and the document, in every world. It keeps this world.
  const keepListening = () => {
    if (listening()) return
    state.erased += 1
    listen()
  }
  let scripts = -1
  try {
    scripts = apply(P.collectionLength, apply(P.scripts, P.document, []), [])
  } catch (error) {}
  state.installedAt = {
    readyState: apply(P.readyState, P.document, []),
    scripts,
    documentElement: apply(P.documentElement, P.document, []) !== null,
  }
  listen()
  if (P.navigation !== null) apply(P.addEventListener, P.navigation, ['navigate', onNavigate, listenerOptions()])
  const observerOptions = blank()
  observerOptions.childList = true
  apply(P.observe, new P.MutationObserverConstructor(keepListening), [P.document, observerOptions])

  const find = (css) => apply(P.querySelector, P.document, [css])
  const focused = () => apply(P.activeElement, P.document, [])
  const settle = () => {
    state.armed = null
  }
  const info = () => ({
    installedAt: state.installedAt,
    erased: state.erased,
    commands: state.commands,
    pings: state.pings,
    navigationApi: P.navigation !== null,
    origin: P.location.origin,
    strayCount: state.strayCount,
  })
  const look = (command) => {
    const element = find(field(command, 'css'))
    if (element === null) return { status: 'missing' }
    state.nextKey += 1
    const key = 'k' + state.nextKey
    apply(P.mapSet, state.looked, [key, element])
    return { status: 'found', key }
  }
  const arm = (command) => {
    keepListening()
    const origin = P.location.origin
    const asked = field(command, 'origins')
    const origins = asked === undefined ? null : asked
    if (origins !== null && !has(origins, origin)) return { status: 'refused', origin }
    const element = find(field(command, 'css'))
    if (element === null) return { status: 'missing' }
    const key = field(command, 'key')
    if (key !== undefined && apply(P.mapGet, state.looked, [key]) !== element) return { status: 'moved' }
    settle()
    const action = field(command, 'action')
    const armed = {
      element,
      action,
      events: action === 'click' ? pointer : typing,
      decides: action === 'press' ? 'keydown' : null,
      origins,
      leaving: null,
      reached: [],
      intercepted: null,
      uncancelable: 0,
      blurred: 0,
      decided: null,
      erasedAtArm: state.erased,
    }
    state.armed = armed
    if (field(command, 'focus') === true) {
      apply(P.focus, element, [])
      if (action === 'fill') {
        try {
          apply(P.select, element, [])
        } catch (error) {}
      }
      if (armed.leaving !== null) {
        settle()
        return { status: 'refused', leaving: armed.leaving }
      }
      const active = focused()
      if (active !== element) {
        settle()
        return { status: 'blocked', check: 'focused', focus: describe(active) }
      }
    }
    return { status: 'armed', origin }
  }
  const verdict = () => {
    keepListening()
    const armed = state.armed
    if (armed === null) return { status: 'none', strayCount: state.strayCount, erased: state.erased }
    settle()
    return {
      status: 'seen',
      reached: armed.reached,
      intercepted: armed.intercepted,
      uncancelable: armed.uncancelable,
      blurred: armed.blurred,
      leaving: armed.leaving,
      element: describe(armed.element),
      erased: state.erased - armed.erasedAtArm,
      focus: describe(focused()),
      strayCount: state.strayCount,
    }
  }
  const command = (json) => {
    state.commands += 1
    const request = P.parse(json)
    const op = field(request, 'op')
    let result
    if (op === 'install') result = info()
    else if (op === 'ping') {
      state.pings += 1
      result = info()
    } else if (op === 'look') result = look(request)
    else if (op === 'arm') result = arm(request)
    else if (op === 'verdict') result = verdict()
    else if (op === 'stray') result = { strayCount: state.strayCount, stray: state.stray, erased: state.erased }
    else result = { status: 'unknown-op' }
    return P.stringify(result)
  }
  return { command }
}`
