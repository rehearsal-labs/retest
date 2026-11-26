import type { Route } from './route.ts'
import { HTML_TYPE, respondWith } from './route.ts'

// Lane D6's pages: what a test reads of an element and of the page, what it waits for, and where the focus goes. Every
// element has a test id, and a status line says what the page heard, so a test checks it on the page.

/** The title of the reads page, longer than the 300 code units Retest's records keep, with its end marked. */
export const READS_TITLE: string = `Reads ${'x'.repeat(320)} end`

const readsPage = `<!doctype html>
<html><head><meta charset="utf-8"><title>${READS_TITLE}</title>
<style>
  #box { position: absolute; left: 10px; top: 20px; width: 100px; height: 50px; }
  #cover { position: absolute; left: 0; top: 120px; width: 300px; height: 40px; background: white; z-index: 1; }
  #covered { position: absolute; left: 10px; top: 125px; }
  #far { margin-top: 3000px; }
</style></head>
<body>
  <p data-testid="status">Saved</p>
  <div data-testid="mixed">Shown<span style="display:none"> hidden</span><script>/* a script's text */</script></div>
  <svg data-testid="drawing" width="10" height="10"><text>Shape</text></svg>
  <input data-testid="name" value="Ada">
  <label data-testid="email-label">Email <input data-testid="email" value="ada@tasks.example"></label>
  <input type="password" data-testid="password" value="typed-by-the-page">
  <a data-testid="docs" href="/reads/next?page=2">Docs</a>
  <ul data-testid="list"><li>Milk</li><li>Bread</li><li>Eggs</li></ul>
  <button data-testid="off" disabled>Off</button>
  <input type="checkbox" data-testid="agree" checked>
  <div id="box" data-testid="box">Box</div>
  <div data-testid="later" hidden>Arrived</div>
  <div data-testid="spinner">Loading</div>
  <input data-testid="title" aria-label="Title">
  <input data-testid="hidden-field" style="display:none">
  <div data-testid="plain">Plain text</div>
  <div id="cover" data-testid="cover"></div>
  <input id="covered" data-testid="covered">
  <input data-testid="search" value="release">
  <div data-testid="heard"></div>
  <div id="far" data-testid="far">Far below</div>
  <script>
    const byTestId = (id) => document.querySelector('[data-testid="' + id + '"]')
    const heard = byTestId('heard')
    const hear = (text) => { heard.textContent = heard.textContent === '' ? text : heard.textContent + ' ' + text }
    byTestId('title').addEventListener('focus', () => hear('title-focus'))
    byTestId('title').addEventListener('blur', () => hear('title-blur'))
    byTestId('search').addEventListener('input', (event) => hear('search=' + event.target.value))
    let scrolled = false
    addEventListener('scroll', () => { if (!scrolled && scrollY > 0) { scrolled = true; hear('scrolled') } })
    setTimeout(() => { byTestId('later').hidden = false; byTestId('spinner').remove() }, 400)
  </script>
</body></html>`

const nextPage = `<!doctype html>
<html><head><meta charset="utf-8"><title>Next page</title></head>
<body><h1 data-testid="heading">Next</h1>
<button data-testid="move">Move</button>
<p data-testid="moved"></p>
<script>
  document.querySelector('[data-testid="move"]').addEventListener('click', () => {
    history.pushState({}, '', '/reads/next?page=3#moved')
    document.querySelector('[data-testid="moved"]').textContent = 'Moved'
  })
</script>
</body></html>`

// A page whose load waits for an image the server holds for a while, so its commit comes well before its load.
const slowPage = `<!doctype html>
<html><head><meta charset="utf-8"><title>Slow</title></head>
<body><p data-testid="slow">Slow page</p><img src="/reads/held-image" alt=""></body></html>`

/** How long the slow page's image is held, so its `load` comes this long after its commit. */
export const HELD_IMAGE_MS = 1500

// A secret is typed here, into a field whose own script turns it round, and into a search that puts it in the address.
const secretsPage = `<!doctype html>
<html><head><meta charset="utf-8"><title>Sign in</title></head>
<body>
  <label>Password <input type="password" data-testid="password"></label>
  <label>Card <input data-testid="card"></label>
  <form action="/reads/next" method="get"><label>Query <input name="q" data-testid="query"></label><button type="submit">Search</button></form>
  <script>
    const card = document.querySelector('[data-testid="card"]')
    card.addEventListener('change', () => { card.value = card.value.split('').reverse().join('') })
  </script>
</body></html>`

/** The value the password page puts in its password fields, which no record of a run may hold in any form (R1, D143). */
export const PASSWORD_CANARY = 'pw-canary-4471-xj'

// Two password fields the page filled itself, and a button that shows the second as text, as a "show password" button
// does; and a web component with a filled password field and its own such button in an open shadow root. A status line
// says when either button did.
const passwordPage = `<!doctype html>
<html><head><meta charset="utf-8"><title>Password</title></head>
<body>
  <label>Password <input type="password" data-testid="password" value="${PASSWORD_CANARY}"></label>
  <label>Shown <input type="password" data-testid="shown" value="${PASSWORD_CANARY}"></label>
  <button data-testid="show">Show</button>
  <p data-testid="status">Hidden</p>
  <password-box></password-box>
  <script>
    // A web component whose password field and its own button sit in an open shadow root.
    customElements.define('password-box', class extends HTMLElement {
      constructor() {
        super()
        const root = this.attachShadow({ mode: 'open' })
        root.innerHTML = '<label>Inner <input type="password" data-testid="inner" value="${PASSWORD_CANARY}"></label><button data-testid="reveal">Reveal</button>'
        root.querySelector('[data-testid="reveal"]').addEventListener('click', () => {
          root.querySelector('[data-testid="inner"]').type = 'text'
          document.querySelector('[data-testid="status"]').textContent = 'Revealed'
        })
      }
    })
    document.querySelector('[data-testid="show"]').addEventListener('click', () => {
      document.querySelector('[data-testid="shown"]').type = 'text'
      document.querySelector('[data-testid="status"]').textContent = 'Shown'
    })
  </script>
</body></html>`

// Fields that remake what is typed into them once it is done, as checkout and sign-in pages do: the card number in
// groups of four, kept in its value attribute as React keeps it and in a data- mirror; a code upper-cased, in the field
// and in a data- copy, beside a data-state of its own; a key reversed into a data- copy; a PIN field whose maxlength is
// the PIN typed; an editable note upper-cased; and a textarea whose text holds its value upper-cased, as React keeps a
// textarea's text.
const typedPage = `<!doctype html>
<html><head><meta charset="utf-8"><title>Typed</title></head>
<body>
  <div data-testid="box">
    <label>Card <input data-testid="card" name="card"></label>
    <label>Code <input data-testid="code" name="code" data-state="ready"></label>
    <label>Reversed <input data-testid="rev" name="rev"></label>
    <label>PIN <input data-testid="pin" name="pin" inputmode="numeric" maxlength="7391"></label>
    <div data-testid="note" contenteditable="true"></div>
    <label>Key <textarea data-testid="key"></textarea></label>
    <p data-testid="saved">Saved</p>
  </div>
  <label>Other <input data-testid="other"></label>
  <script>
    const byTestId = (id) => document.querySelector('[data-testid="' + id + '"]')
    const card = byTestId('card')
    card.addEventListener('change', () => {
      card.value = card.value.replace(/(\\d{4})(?=\\d)/g, '$1 ')
      card.setAttribute('value', card.value)
      card.setAttribute('data-value', card.value)
    })
    const code = byTestId('code')
    code.addEventListener('change', () => {
      code.value = code.value.toUpperCase()
      code.setAttribute('data-upper', code.value)
    })
    const rev = byTestId('rev')
    rev.addEventListener('change', () => { rev.setAttribute('data-reversed', [...rev.value].reverse().join('')) })
    const note = byTestId('note')
    note.addEventListener('blur', () => { note.textContent = note.textContent.toUpperCase() })
    const key = byTestId('key')
    key.addEventListener('change', () => { key.textContent = key.value.toUpperCase() })
  </script>
</body></html>`

// A password field the page filled and marks invalid, as a form's validation does, which its "show" button swaps for a
// new text field, as Vue's v-if, Svelte's {#if} and Angular's @if do: the new field has the old one's id, name and
// label.
const swapPage = `<!doctype html>
<html><head><meta charset="utf-8"><title>Swap</title></head>
<body>
  <div><label for="secret">Secret</label><input id="secret" name="secret" type="password" value="${PASSWORD_CANARY}" data-state="invalid" data-invalid=""></div>
  <button data-testid="show">Show secret</button>
  <p data-testid="status">Hidden</p>
  <script>
    document.querySelector('[data-testid="show"]').addEventListener('click', () => {
      const old = document.getElementById('secret')
      const next = document.createElement('input')
      next.id = 'secret'
      next.name = 'secret'
      next.type = 'text'
      next.value = old.value
      old.replaceWith(next)
      document.querySelector('[data-testid="status"]').textContent = 'Shown'
    })
  </script>
</body></html>`

// A frame of the page's own origin with a password field the page filled, and a "show" button in the top page that
// turns it to text.
const framedPage = `<!doctype html>
<html><head><meta charset="utf-8"><title>Framed</title></head>
<body>
  <iframe data-testid="widget" src="/reads/frame-inner"></iframe>
  <button data-testid="show">Show</button>
  <p data-testid="status">Hidden</p>
  <script>
    document.querySelector('[data-testid="show"]').addEventListener('click', () => {
      document.querySelector('iframe').contentDocument.querySelector('[data-testid="inner"]').type = 'text'
      document.querySelector('[data-testid="status"]').textContent = 'Shown'
    })
  </script>
</body></html>`

const frameInnerPage = `<!doctype html><html><head><meta charset="utf-8"><title>Inner</title></head><body><label>Inner <input type="password" data-testid="inner" value="${PASSWORD_CANARY}"></label></body></html>`

// How long the later page waits before it changes its address, after its button is clicked.
const LATER_ADDRESS_MS = 1500

// A page whose button changes its address a while later, with no navigation, as a page that saves and then moves does.
const laterPage = `<!doctype html>
<html><head><meta charset="utf-8"><title>Later</title></head>
<body>
  <button data-testid="later">Save</button>
  <script>
    document.querySelector('[data-testid="later"]').addEventListener('click', () => {
      setTimeout(() => history.pushState({}, '', '/reads/later?done=1'), ${LATER_ADDRESS_MS})
    })
  </script>
</body></html>`

const missingPage = `<!doctype html><html><head><meta charset="utf-8"><title>Not found</title></head><body><p data-testid="missing">Not here</p></body></html>`

/** The routes of the reads pages. */
export function readsRoutes(): Route[] {
  return [
    ['GET /reads', (_request, response) => respondWith(response, 200, HTML_TYPE, readsPage)],
    ['GET /reads/next', (_request, response) => respondWith(response, 200, HTML_TYPE, nextPage)],
    ['GET /reads/slow', (_request, response) => respondWith(response, 200, HTML_TYPE, slowPage)],
    ['GET /reads/secrets', (_request, response) => respondWith(response, 200, HTML_TYPE, secretsPage)],
    ['GET /reads/missing', (_request, response) => respondWith(response, 404, HTML_TYPE, missingPage)],
    ['GET /reads/password', (_request, response) => respondWith(response, 200, HTML_TYPE, passwordPage)],
    ['GET /reads/typed', (_request, response) => respondWith(response, 200, HTML_TYPE, typedPage)],
    ['GET /reads/swap', (_request, response) => respondWith(response, 200, HTML_TYPE, swapPage)],
    ['GET /reads/framed', (_request, response) => respondWith(response, 200, HTML_TYPE, framedPage)],
    ['GET /reads/frame-inner', (_request, response) => respondWith(response, 200, HTML_TYPE, frameInnerPage)],
    ['GET /reads/later', (_request, response) => respondWith(response, 200, HTML_TYPE, laterPage)],
    [
      'GET /reads/referer',
      (request, response) => {
        const referer = request.headers.referer ?? 'none'
        respondWith(response, 200, HTML_TYPE, `<!doctype html><html><head><meta charset="utf-8"><title>Referer</title></head><body><p data-testid="referer">${referer.replace(/[<&]/g, '')}</p></body></html>`)
      },
    ],
    [
      'GET /reads/held-image',
      (_request, response) => {
        const timer = setTimeout(() => respondWith(response, 200, 'image/svg+xml', '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>'), HELD_IMAGE_MS)
        response.on('close', () => clearTimeout(timer))
      },
    ],
  ]
}
