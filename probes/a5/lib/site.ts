import type { AddressInfo } from 'node:net'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { createServer } from 'node:http'
import { consoleCasePage, consoleFramePage, consoleWorkerScript } from './console-cases.ts'

// The pages every probe opens. `base` is the site, on 127.0.0.1. `crossBase` is a second server on localhost, which
// is another site for every engine, for the frame of another site in probe A6.

export type Site = { base: string; crossBase: string; hits(path: string): number; close(): Promise<void> }

const home = `<!doctype html><meta charset="utf-8"><title>home</title>
<p id="cookie"></p>
<a id="go" href="/second?raw=1">go</a>
<button id="alert" onclick="alert('from-page'); document.querySelector('#alert-out').textContent = 'closed'">alert</button>
<p id="alert-out"></p>
<button id="confirm" onclick="document.querySelector('#confirm-out').textContent = 'confirm:' + confirm('sure?')">confirm</button>
<p id="confirm-out"></p>
<button id="log" onclick="console.log('page-log')">log</button>
<button id="fetch" onclick="fetch('/api').then((r) => r.text()).then((t) => { document.querySelector('#fetch-out').textContent = t })">fetch</button>
<p id="fetch-out"></p>
<button id="routed" onclick="fetch('/routed?' + Date.now()).then((r) => r.text()).then((t) => { document.querySelector('#routed-out').textContent = t }, () => { document.querySelector('#routed-out').textContent = 'error' })">routed</button>
<p id="routed-out"></p>
<a id="download" href="/file.csv" download>download</a>
<button id="popup" onclick="window.open('/second?popup=1')">popup</button>
<button id="late" hidden onclick="window.__lateClicks = (window.__lateClicks || 0) + 1">late</button>
<input id="password" type="password">
<input id="text">
<script>document.querySelector('#cookie').textContent = document.cookie</script>`

// The cross-site server listens on every address, so `localhost` reaches it whether it resolves to ::1 or 127.0.0.1.
function listen(server: Server, host: string | undefined): Promise<string> {
  return new Promise((resolve) => {
    server.listen(0, host, () => resolve(String((server.address() as AddressInfo).port)))
  })
}

export async function startSite(): Promise<Site> {
  const seen = new Map<string, number>()
  let crossBase = ''
  const answer = (request: IncomingMessage, response: ServerResponse): void => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    seen.set(url.pathname, (seen.get(url.pathname) ?? 0) + 1)
    const send = (status: number, type: string, body: string, headers: Record<string, string> = {}): void => {
      response.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', ...headers })
      response.end(body)
    }
    if (url.pathname === '/') return send(200, 'text/html', home)
    if (url.pathname === '/second') return send(200, 'text/html', '<!doctype html><title>second</title><p>second</p>')
    if (url.pathname === '/api') return send(200, 'text/plain', 'api-answer')
    if (url.pathname === '/routed') return send(200, 'text/plain', 'server')
    if (url.pathname === '/echo-cookie') return send(200, 'text/plain', (request.headers.cookie ?? '').includes('probe_cookie') ? 'cookie sent' : 'no cookie')
    if (url.pathname === '/hang-route') return send(200, 'text/plain', 'server-hang-route')
    if (url.pathname === '/file.csv') return send(200, 'text/csv', 'a,b\n1,2\n', { 'content-disposition': 'attachment; filename=probe.csv' })
    if (url.pathname === '/a6') return send(200, 'text/html', consoleCasePage(url.searchParams.get('case') ?? 'text', crossBase))
    if (url.pathname === '/a6worker.js') return send(200, 'text/javascript', consoleWorkerScript)
    if (url.pathname === '/a6frame') return send(200, 'text/html', consoleFramePage)
    send(404, 'text/plain', 'missing')
  }
  const server = createServer(answer)
  const cross = createServer(answer)
  const port = await listen(server, '127.0.0.1')
  const crossPort = await listen(cross, undefined)
  crossBase = `http://localhost:${crossPort}`
  return {
    base: `http://127.0.0.1:${port}`,
    crossBase,
    hits: (path) => seen.get(path) ?? 0,
    close: async () => {
      for (const each of [server, cross]) {
        each.closeAllConnections()
        await new Promise<void>((resolve) => each.close(() => resolve()))
      }
    },
  }
}
