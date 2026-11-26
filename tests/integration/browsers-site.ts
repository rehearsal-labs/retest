import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'

// Lane D5's site for the browser context settings: a page that reads back each setting into an element of its own, a
// page behind HTTP authentication, a service worker to register, and a page that keeps a record in IndexedDB. It
// counts the requests to each path and notes whether each came with credentials, so a case can see what reached it.

/** A user name and password the site's `/private` page asks for. */
export type SiteAccount = { readonly username: string; readonly password: string }

export type BrowsersSite = {
  readonly url: string
  /** How many requests reached each path. */
  requests(path: string): number
  /** Whether each request to `/private` came with an `Authorization` header, in the order they came. */
  authorizations(): readonly boolean[]
}

// Reads the settings a page shows, each into the element whose test id names it, and again whenever the size changes.
const probe = String.raw`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Probe</title>
<p data-testid="language"></p><p data-testid="zone"></p><p data-testid="offset"></p>
<p data-testid="dark"></p><p data-testid="reduce"></p><p data-testid="forced"></p>
<p data-testid="screen"></p><p data-testid="viewport"></p><p data-testid="ratio"></p><p data-testid="online"></p>
<script>
  const set = (id, text) => { document.querySelector('[data-testid="' + id + '"]').textContent = String(text) }
  const read = () => {
    set('language', navigator.language)
    set('zone', Intl.DateTimeFormat().resolvedOptions().timeZone)
    set('offset', new Date(Date.UTC(2026, 0, 15)).getTimezoneOffset())
    set('dark', matchMedia('(prefers-color-scheme: dark)').matches)
    set('reduce', matchMedia('(prefers-reduced-motion: reduce)').matches)
    set('forced', matchMedia('(forced-colors: active)').matches)
    set('screen', screen.width + 'x' + screen.height)
    set('viewport', innerWidth + 'x' + innerHeight)
    set('ratio', devicePixelRatio)
    set('online', navigator.onLine)
  }
  read()
  addEventListener('resize', read)
</script>`

const place = String.raw`<!doctype html><meta charset="utf-8"><title>Place</title>
<p data-testid="permission">asking</p><p data-testid="place">asking</p>
<script>
  const set = (id, text) => { document.querySelector('[data-testid="' + id + '"]').textContent = String(text) }
  // The permission is asked for before the place, so its answer never depends on whether the place was read yet.
  navigator.permissions.query({ name: 'geolocation' }).then((status) => set('permission', status.state), () => set('permission', 'unknown')).then(() => {
    navigator.geolocation.getCurrentPosition((position) => set('place', position.coords.latitude + ',' + position.coords.longitude), (error) => set('place', 'error ' + error.code), { timeout: 5000 })
  })
</script>`

const worker = String.raw`<!doctype html><meta charset="utf-8"><title>Worker</title>
<p data-testid="worker">asking</p>
<script>
  const set = (text) => { document.querySelector('[data-testid="worker"]').textContent = text }
  // Playwright blocks a registration by answering it with nothing, so the page reads what it was given.
  if (!('serviceWorker' in navigator)) set('none')
  else navigator.serviceWorker.register('/sw.js').then((registration) => set(registration === undefined ? 'blocked' : 'registered'), () => set('refused'))
</script>`

const store = String.raw`<!doctype html><meta charset="utf-8"><title>Store</title>
<p data-testid="stored">storing</p>
<script>
  const set = (text) => { document.querySelector('[data-testid="stored"]').textContent = text }
  const opening = indexedDB.open('auth', 1)
  opening.onupgradeneeded = () => opening.result.createObjectStore('tokens', { keyPath: 'id' })
  opening.onsuccess = () => {
    const writing = opening.result.transaction('tokens', 'readwrite')
    writing.objectStore('tokens').put({ id: 'session', token: 'token-of-ada', since: new Date(Date.UTC(2026, 10, 30)) })
    writing.oncomplete = () => set('stored')
  }
  opening.onerror = () => set('failed')
</script>`

const stored = String.raw`<!doctype html><meta charset="utf-8"><title>Stored</title>
<p data-testid="token">reading</p>
<script>
  const set = (text) => { document.querySelector('[data-testid="token"]').textContent = text }
  const opening = indexedDB.open('auth')
  opening.onsuccess = () => {
    const names = [...opening.result.objectStoreNames]
    if (!names.includes('tokens')) return set('none')
    const reading = opening.result.transaction('tokens').objectStore('tokens').get('session')
    reading.onsuccess = () => set(reading.result === undefined ? 'none' : reading.result.token + ' since ' + reading.result.since.toISOString().slice(0, 10))
  }
  opening.onerror = () => set('failed')
</script>`

/**
 * Serves the site on the loopback address, closed after the test. `/private` answers 401 with a Basic challenge unless
 * the request brings `account`, and then says who signed in.
 */
export async function serveBrowsersSite(t: TestContext, account?: SiteAccount, extraPages: Readonly<Record<string, string>> = {}): Promise<BrowsersSite> {
  const counts = new Map<string, number>()
  const authorizations: boolean[] = []
  const expected = account === undefined ? undefined : `Basic ${Buffer.from(`${account.username}:${account.password}`).toString('base64')}`
  const pages: Readonly<Record<string, string>> = { '/probe': probe, '/place': place, '/worker': worker, '/store': store, '/stored': stored, '/': '<!doctype html><title>Home</title><p data-testid="home">Home</p>', ...extraPages }
  const server = createServer((request, response) => {
    const path = (request.url ?? '/').split('?')[0] ?? '/'
    counts.set(path, (counts.get(path) ?? 0) + 1)
    if (request.method === 'POST') {
      response.end()
      return
    }
    if (path === '/sw.js') {
      response.writeHead(200, { 'content-type': 'text/javascript', 'cache-control': 'no-store' })
      response.end("self.addEventListener('install', () => self.skipWaiting())")
      return
    }
    if (path === '/private') {
      const given = request.headers.authorization
      authorizations.push(given !== undefined)
      if (expected !== undefined && given === expected) {
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
        response.end(`<!doctype html><title>Private</title><p data-testid="who">Signed in as ${account?.username ?? ''}</p>`)
        return
      }
      response.writeHead(401, { 'content-type': 'text/html; charset=utf-8', 'www-authenticate': 'Basic realm="Retest"', 'cache-control': 'no-store' })
      response.end('<!doctype html><title>Private</title><p data-testid="who">Not signed in</p>')
      return
    }
    const html = pages[path]
    response.writeHead(html === undefined ? 404 : 200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    response.end(html ?? 'Not found')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  return { url: `http://127.0.0.1:${address.port}`, requests: (path) => counts.get(path) ?? 0, authorizations: () => [...authorizations] }
}
