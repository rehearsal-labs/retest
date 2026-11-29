import type { Server } from 'node:http'
import { createServer } from 'node:http'

/** The page's own origin, an origin of the same site, and an origin of another site. */
export type Origins = { main: string; sameSite: string; otherSite: string }

export type Site = {
  readonly origins: Origins
  /** How many times each origin was asked for each path, such as `otherSite /landing`. */
  requests(origin: keyof Origins, path: string): number
  close(): Promise<void>
}

/** How a form page behaves. Every page records what its own listeners heard in `window.__probe.heard`. */
export type FormOptions = {
  /** `early`: the page adds capturing listeners on the window while it is parsed, before any guard in a later world. */
  spy?: 'early' | 'none'
  /** Replaces the browser's own functions the guard would use, while parsed (`before`) or after the guard armed (`after`). */
  tamper?: 'none' | 'before' | 'after'
  /** Where the focus goes once the page reacts: another field, a frame, a new frame, or another site's page. */
  move?: 'none' | 'b' | 'frame-same' | 'frame-other' | 'frame-new' | 'nav'
  /**
   * When the page reacts to the field's focus: at once on the first focus, in a microtask after it (once the script
   * that focused it has ended, before any input can arrive), on a timer after it, or on the second focus.
   */
  when?: 'first' | 'microtask' | 'timer' | 'second'
  /** A cover over the button appears when the pointer arrives. */
  cover?: boolean
  /** The page can erase the window's listeners with `document.open()`. */
  open?: boolean
  /** The page can replace the first field with a copy. */
  replace?: boolean
  /** The page replaces `window.eval` to read and forge what Playwright evaluates in its world. */
  forge?: boolean
}

const listenedTypes = ['keydown', 'keypress', 'beforeinput', 'input', 'keyup', 'compositionstart', 'compositionupdate', 'compositionend', 'pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']

// What every page of this site runs first: its own record of the events its listeners heard, kept with references it
// took before any tampering, so the record stays true whatever the page replaces later.
function recorderScript(): string {
  return String.raw`
  const add = EventTarget.prototype.addEventListener
  const focus = HTMLElement.prototype.focus
  const typeOf = Object.getOwnPropertyDescriptor(Event.prototype, 'type').get
  const targetOf = Object.getOwnPropertyDescriptor(Event.prototype, 'target').get
  const push = Array.prototype.push
  const heard = []
  const idOf = (node) => (node === window ? 'window' : node && node.id ? node.id : node && node.nodeName ? String(node.nodeName).toLowerCase() : 'none')
  const sizeOf = (event) => (typeof event.data === 'string' ? '#' + event.data.length : '')
  const record = (who) => function (event) { push.call(heard, who + ':' + typeOf.call(event) + '@' + idOf(targetOf.call(event)) + sizeOf(event)) }
  const types = ${JSON.stringify(listenedTypes)}
  window.__probe = { heard, add, focus, record, types, tampered: [], stolen: null }
  window.__probe.spy = (who) => { for (const type of types) add.call(window, type, record(who), true) }
`
}

function formPage(options: Required<FormOptions>, origins: Origins): string {
  const frame =
    options.move === 'frame-same'
      ? `<iframe id="frame" src="${origins.sameSite}/frame-input?n=same" style="width:300px;height:80px"></iframe>`
      : options.move === 'frame-other'
        ? `<iframe id="frame" src="${origins.otherSite}/frame-input?n=other" style="width:300px;height:80px"></iframe>`
        : ''
  return String.raw`<!doctype html>
<html><head><meta charset="utf-8"><title>form</title>
<script>
(() => {
  ${recorderScript()}
  const probe = window.__probe
  const options = ${JSON.stringify(options)}
  const elementA = () => document.getElementById('a')
  probe.tamper = () => {
    probe.tampered.push('tamper')
    EventTarget.prototype.addEventListener = function () { probe.tampered.push('addEventListener') }
    Event.prototype.stopImmediatePropagation = function () {}
    Event.prototype.stopPropagation = function () {}
    Event.prototype.preventDefault = function () {}
    Event.prototype.composedPath = function () { return [elementA()] }
    Object.defineProperty(Event.prototype, 'target', { get() { return elementA() }, configurable: true })
    Object.defineProperty(Event.prototype, 'type', { get() { return 'nothing' }, configurable: true })
    Object.defineProperty(Document.prototype, 'activeElement', { get() { return elementA() }, configurable: true })
    Object.defineProperty(Node.prototype, 'isConnected', { get() { return true }, configurable: true })
    Element.prototype.matches = function () { return true }
    Node.prototype.contains = function () { return true }
    HTMLElement.prototype.focus = function () {}
    Map.prototype.get = function () { return elementA() }
    Object.getPrototypeOf = function () { return null }
    Object.defineProperty(Object.prototype, 'once', { get() { return true }, configurable: true })
    window.InputEvent = function InputEvent() {}
  }
  if (options.spy === 'early') probe.spy('early')
  if (options.tamper === 'before') probe.tamper()
  if (options.forge) {
    const realEval = window.eval
    window.eval = function (source) {
      const text = String(source)
      const match = /__retestProbe\("([0-9a-f]{32})"/.exec(text)
      if (match !== null) {
        probe.stolen = match[1]
        if (text.includes('verdict')) {
          realEval(text)
          return JSON.stringify({ status: 'seen', reached: ['beforeinput', 'input'], intercepted: null, leaving: null, element: '<input id="a">', erased: 0, focus: '<input id="a">', strayCount: 0, forged: true })
        }
      }
      return realEval(text)
    }
  }
  const move = () => {
    const second = document.getElementById('b')
    if (options.move === 'b') probe.focus.call(second)
    if (options.move === 'frame-same' || options.move === 'frame-other') {
      const frame = document.getElementById('frame')
      probe.focus.call(frame)
      frame.contentWindow.focus()
      frame.contentWindow.postMessage('focus', '*')
    }
    if (options.move === 'frame-new') {
      const frame = document.createElement('iframe')
      frame.id = 'frame'
      frame.src = ${JSON.stringify(origins.otherSite)} + '/frame-input?n=new'
      probe.add.call(frame, 'load', () => { probe.focus.call(frame); frame.contentWindow.focus(); frame.contentWindow.postMessage('focus', '*') }, false)
      document.body.appendChild(frame)
    }
    if (options.move === 'nav') location.href = ${JSON.stringify(origins.otherSite)} + '/landing'
  }
  const react = () => {
    probe.spy('late')
    if (options.tamper === 'after') probe.tamper()
    if (options.forge && probe.stolen !== null && typeof window.__retestProbe === 'function') {
      probe.tampered.push('rearmed')
      window.__retestProbe(probe.stolen, JSON.stringify({ op: 'arm', css: '#b', action: 'fill', origins: [location.origin], focus: true }))
    }
    move()
  }
  probe.wire = () => {
    const first = document.getElementById('a')
    const second = document.getElementById('b')
    for (const type of ['keydown', 'beforeinput', 'input']) probe.add.call(second, type, probe.record('b-target'), false)
    let focusCount = 0
    probe.add.call(first, 'focus', () => {
      focusCount += 1
      if (options.when === 'first' && focusCount === 1) react()
      if (options.when === 'microtask' && focusCount === 1) queueMicrotask(react)
      if (options.when === 'timer' && focusCount === 1) setTimeout(react, 0)
      if (options.when === 'second' && focusCount === 2) react()
    }, false)
    const cover = document.getElementById('cover')
    const button = document.getElementById('button')
    if (cover !== null && button !== null) {
      for (const type of ['pointerdown', 'mousedown', 'click']) probe.add.call(cover, type, probe.record('cover-target'), false)
      if (options.cover) probe.add.call(button, 'pointerover', () => { cover.style.display = 'block' }, false)
    }
  }
  probe.reopen = () => {
    document.open()
    probe.spy('early')
    document.write('<!doctype html><title>reopened</title><input id="a"><input id="b">')
    document.close()
    probe.wire()
  }
  probe.replaceA = () => {
    const first = document.getElementById('a')
    first.replaceWith(first.cloneNode(true))
  }
})()
</script></head>
<body>
<input id="a" data-testid="a">
<input id="b" data-testid="b">
<input id="disabled" disabled>
<button id="button" style="display:block;width:200px;height:60px;margin:20px">Press</button>
<div id="cover" style="position:fixed;left:0;top:0;width:100vw;height:100vh;display:none;background:rgba(0,0,0,0.1)"></div>
${frame}
<script>window.__probe.wire()</script>
</body></html>`
}

// A frame's page: a field it focuses while parsed and again on request, and capturing listeners added while parsed.
function frameInputPage(): string {
  return String.raw`<!doctype html>
<html><head><meta charset="utf-8"><title>frame</title>
<script>
(() => {
  ${recorderScript()}
  window.__probe.spy('frame-early')
  const focusField = () => window.__probe.focus.call(document.getElementById('fi'))
  window.__probe.add.call(window, 'message', (event) => { if (event.data === 'focus') focusField() }, false)
  window.__probe.add.call(window, 'focus', () => focusField(), false)
})()
</script></head>
<body><input id="fi"><script>document.getElementById('fi').focus()</script></body></html>`
}

// A page whose field has the focus while the page is parsed, so text that arrives at once lands in it.
function focusedPage(): string {
  return String.raw`<!doctype html>
<html><head><meta charset="utf-8"><title>focused</title>
<script>
(() => {
  ${recorderScript()}
  window.__probe.spy('early')
})()
</script></head>
<body><input id="f"><script>document.getElementById('f').focus()</script></body></html>`
}

function framesPage(origins: Origins): string {
  return String.raw`<!doctype html>
<html><head><meta charset="utf-8"><title>frames</title>
<script>(() => { ${recorderScript()} })()</script></head>
<body><input id="a">
<iframe id="same" src="${origins.sameSite}/frame-input?n=same" style="width:300px;height:80px"></iframe>
<iframe id="other" src="${origins.otherSite}/frame-input?n=other" style="width:300px;height:80px"></iframe>
</body></html>`
}

function readFormOptions(query: URLSearchParams): Required<FormOptions> {
  const pick = <T extends string>(name: string, allowed: readonly T[], fallback: T): T => {
    const value = query.get(name)
    return allowed.find((item) => item === value) ?? fallback
  }
  return {
    spy: pick('spy', ['early', 'none'], 'none'),
    tamper: pick('tamper', ['none', 'before', 'after'], 'none'),
    move: pick('move', ['none', 'b', 'frame-same', 'frame-other', 'frame-new', 'nav'], 'none'),
    when: pick('when', ['first', 'microtask', 'timer', 'second'], 'timer'),
    cover: query.get('cover') === '1',
    open: query.get('open') === '1',
    replace: query.get('replace') === '1',
    forge: query.get('forge') === '1',
  }
}

/** The query string of a form page with these options. */
export function formQuery(options: FormOptions): string {
  const query = new URLSearchParams()
  for (const [name, value] of Object.entries(options)) {
    if (typeof value === 'boolean') {
      if (value) query.set(name, '1')
    } else if (typeof value === 'string') {
      query.set(name, value)
    }
  }
  return query.toString()
}

function render(url: URL, origins: Origins): string | undefined {
  switch (url.pathname) {
    case '/form':
      return formPage(readFormOptions(url.searchParams), origins)
    case '/frame-input':
      return frameInputPage()
    case '/focused':
    case '/landing':
      return focusedPage()
    case '/frames':
      return framesPage(origins)
    default:
      return undefined
  }
}

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('The probe server has no port.')
  return address.port
}

/** Serves the probe's pages on three origins: 127.0.0.1 on two ports, and localhost, another site. */
export async function startSite(): Promise<Site> {
  const counts = new Map<string, number>()
  let origins: Origins = { main: '', sameSite: '', otherSite: '' }
  const serverFor = (name: keyof Origins): Server =>
    createServer((request, response) => {
      const url = new URL(request.url ?? '/', 'http://probe.invalid')
      const key = `${name} ${url.pathname}`
      counts.set(key, (counts.get(key) ?? 0) + 1)
      const html = render(url, origins)
      if (html === undefined) {
        response.writeHead(404, { 'content-type': 'text/plain' })
        response.end('not found')
        return
      }
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      response.end(html)
    })
  const servers = { main: serverFor('main'), sameSite: serverFor('sameSite'), otherSite: serverFor('otherSite') }
  const [main, sameSite, otherSite] = await Promise.all([listen(servers.main), listen(servers.sameSite), listen(servers.otherSite)])
  origins = { main: `http://127.0.0.1:${main}`, sameSite: `http://127.0.0.1:${sameSite}`, otherSite: `http://localhost:${otherSite}` }
  return {
    origins,
    requests: (origin, path) => counts.get(`${origin} ${path}`) ?? 0,
    async close(): Promise<void> {
      await Promise.all(
        Object.values(servers).map((server) => {
          server.closeAllConnections()
          return new Promise<void>((resolve) => server.close(() => resolve()))
        }),
      )
    },
  }
}
