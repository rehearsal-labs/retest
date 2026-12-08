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

// A secret is typed here, into a password field, and into a search that puts it in the address.
const secretsPage = `<!doctype html>
<html><head><meta charset="utf-8"><title>Sign in</title></head>
<body>
  <label>Password <input type="password" data-testid="password"></label>
  <form action="/reads/next" method="get"><label>Query <input name="q" data-testid="query"></label><button type="submit">Search</button></form>
</body></html>`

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
