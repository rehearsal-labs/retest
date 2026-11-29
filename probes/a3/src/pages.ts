import type { Area } from './codes.ts'
import { createServer } from 'node:http'
import { codeCellsHtml, paintCodesScript } from './codes.ts'

// Every page is drawn for a 1280 by 720 viewport. Areas are fractions of the picture, so they hold at any frame size
// with the viewport's proportions.

export const VIEWPORT = { width: 1280, height: 720 } as const

const BLOCK_PADDING = 16

/** The nine code blocks of the clock page, left to right and top to bottom. They are painted in the same frame. */
export const CLOCK_BLOCKS: readonly Area[] = Array.from({ length: 9 }, (_, index) => {
  const column = index % 3
  const row = Math.floor(index / 3)
  return { x: column / 3 + BLOCK_PADDING / VIEWPORT.width, y: row / 3 + BLOCK_PADDING / VIEWPORT.height, width: 1 / 3 - (2 * BLOCK_PADDING) / VIEWPORT.width, height: 1 / 3 - (2 * BLOCK_PADDING) / VIEWPORT.height }
})

/** The middle block of the clock page. */
export const CLOCK_CENTRE: Area = CLOCK_BLOCKS[4] ?? { x: 0, y: 0, width: 1, height: 1 }

const clockPage = `<!doctype html><html><head><meta charset="utf-8"><title>clock</title><style>
html, body { margin: 0; width: 100%; height: 100%; overflow: hidden; background: rgb(128, 128, 128) }
#blocks { display: grid; grid-template-columns: repeat(3, 1fr); grid-template-rows: repeat(3, 1fr); width: 100vw; height: 100vh }
.code { box-sizing: border-box; padding: ${BLOCK_PADDING}px; display: grid; grid-template-columns: repeat(4, 1fr); grid-template-rows: repeat(3, 1fr) }
.code div { background: rgb(0, 0, 0) }
</style></head><body><div id="blocks">${Array.from({ length: 9 }, () => `<div class="code">${codeCellsHtml()}</div>`).join('')}</div>
<script>${paintCodesScript()}</script></body></html>`

// The moving page: an app-like column of text that scrolls two pixels a frame, a progress bar, and a code block fixed in
// the top right corner, 320 by 180 with 10 px of padding.
export const MOVING_CODE: Area = { x: (VIEWPORT.width - 320 + 10) / VIEWPORT.width, y: 10 / VIEWPORT.height, width: 300 / VIEWPORT.width, height: 160 / VIEWPORT.height }

const words = ['order', 'invoice', 'customer', 'shipping', 'address', 'payment', 'status', 'pending', 'delivered', 'refund', 'account', 'settings', 'report', 'total', 'tax', 'discount', 'quantity', 'product', 'review', 'support', 'ticket', 'message', 'team', 'project']

function textLines(count: number): string {
  let seed = 7
  const next = (): number => {
    seed = (seed * 1103515245 + 12345) % 2147483648
    return seed
  }
  const lines: string[] = []
  for (let line = 0; line < count; line++) {
    const length = 6 + (next() % 9)
    const text = Array.from({ length }, () => words[next() % words.length] ?? 'item').join(' ')
    lines.push(line % 12 === 0 ? `<h3>Section ${line / 12 + 1}: ${text}</h3>` : `<p>${line + 1}. ${text}</p>`)
  }
  return lines.join('\n')
}

const movingPage = `<!doctype html><html><head><meta charset="utf-8"><title>moving</title><style>
html, body { margin: 0; height: 100%; overflow: hidden; background: rgb(255, 255, 255); font: 16px/24px sans-serif; color: rgb(34, 34, 34) }
#text { position: absolute; left: 40px; top: 0; width: 860px }
#text p, #text h3 { margin: 0; height: 24px; white-space: nowrap; overflow: hidden }
#text h3 { color: rgb(20, 60, 140) }
.code { position: fixed; right: 0; top: 0; width: 320px; height: 180px; box-sizing: border-box; padding: 10px; display: grid; grid-template-columns: repeat(4, 1fr); grid-template-rows: repeat(3, 1fr); background: rgb(128, 128, 128) }
#bar { position: fixed; left: 0; bottom: 0; height: 12px; width: 0; background: rgb(50, 100, 200) }
</style></head><body><div id="text">${textLines(600)}</div><div class="code">${codeCellsHtml()}</div><div id="bar"></div>
<script>
const text = document.getElementById('text')
const bar = document.getElementById('bar')
let frame = 0
${paintCodesScript(`frame += 1; text.style.top = (-((frame * 2) % (600 * 24 - 720))) + 'px'; bar.style.width = ((frame * 4) % 1280) + 'px'`)}
</script></body></html>`

const stillPage = `<!doctype html><html><head><meta charset="utf-8"><title>still</title><style>
html, body { margin: 0; height: 100%; overflow: hidden; background: rgb(250, 250, 250); font: 16px/24px sans-serif; color: rgb(34, 34, 34) }
main { padding: 32px 48px; width: 880px }
table { border-collapse: collapse; width: 100% } td, th { border: 1px solid rgb(200, 200, 200); padding: 4px 8px; text-align: left }
label { display: block; margin-top: 12px } input { width: 320px; height: 28px }
</style></head><body><main><h1>Order 1042</h1><p>Placed by a customer and waiting for payment. Nothing on this page moves.</p>
<table><tr><th>Product</th><th>Quantity</th><th>Price</th></tr>${Array.from({ length: 8 }, (_, index) => `<tr><td>Product ${index + 1}</td><td>${index + 2}</td><td>${(index + 1) * 7}.00</td></tr>`).join('')}</table>
<label>Email <input value="customer@example.com"></label><label>Address <input value="1 Example Street"></label></main></body></html>`

// The secret page: blue until something is typed, then flashing red until Escape, then green. A small square in the
// top left corner changes on every frame so the stream has frames to send in each state.
export const SECRET_CENTRE: Area = { x: 0.35, y: 0.35, width: 0.3, height: 0.3 }
export const SECRET_CODE: Area = { x: (VIEWPORT.width - 240 + 8) / VIEWPORT.width, y: 8 / VIEWPORT.height, width: 224 / VIEWPORT.width, height: 119 / VIEWPORT.height }

const secretPage = `<!doctype html><html><head><meta charset="utf-8"><title>secret</title><style>
html, body { margin: 0; height: 100%; overflow: hidden } body { background: rgb(0, 0, 255) }
#spin { position: fixed; left: 0; top: 0; width: 48px; height: 48px; background: rgb(96, 96, 96) }
.code { position: fixed; right: 0; top: 0; width: 240px; height: 135px; box-sizing: border-box; padding: 8px; display: grid; grid-template-columns: repeat(4, 1fr); grid-template-rows: repeat(3, 1fr); background: rgb(128, 128, 128) }
#entry { position: fixed; left: 16px; bottom: 16px; width: 160px; height: 24px }
</style></head><body><div id="spin"></div><div class="code">${codeCellsHtml()}</div><input id="entry" autocomplete="off">
<script>
const spin = document.getElementById('spin')
const entry = document.getElementById('entry')
let state = 'blue'
let flip = false
entry.addEventListener('input', () => { if (state === 'blue') state = 'red' })
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return
  state = 'green'
  entry.value = ''
  document.body.style.background = 'rgb(0, 255, 0)'
})
${paintCodesScript(`flip = !flip; spin.style.background = flip ? 'rgb(96, 96, 96)' : 'rgb(160, 160, 160)'; if (state === 'red') document.body.style.background = flip ? 'rgb(255, 0, 0)' : 'rgb(224, 0, 0)'`)}
</script></body></html>`

// A grey page whose top 60 percent never changes, for finding anything Playwright would draw over it. The input sits in
// the bottom left corner and a square in the bottom right corner changes on every frame.
export const UNIFORM_CHECK: Area = { x: 0, y: 0, width: 1, height: 0.6 }

const uniformPage = `<!doctype html><html><head><meta charset="utf-8"><title>uniform</title><style>
html, body { margin: 0; height: 100%; overflow: hidden; background: rgb(128, 128, 128) }
#spin { position: fixed; right: 0; bottom: 0; width: 48px; height: 48px; background: rgb(96, 96, 96) }
#entry { position: fixed; left: 16px; bottom: 16px; width: 160px; height: 24px }
</style></head><body><div id="spin"></div><input id="entry" autocomplete="off">
<script>
const spin = document.getElementById('spin')
let flip = false
function turn() { flip = !flip; spin.style.background = flip ? 'rgb(96, 96, 96)' : 'rgb(160, 160, 160)'; requestAnimationFrame(turn) }
requestAnimationFrame(turn)
</script></body></html>`

const pages: Record<string, string> = { '/clock': clockPage, '/moving': movingPage, '/still': stillPage, '/secret': secretPage, '/uniform': uniformPage }

export type Site = { url(path: string): string; close(): Promise<void> }

/** Serves the probe pages on loopback. */
export async function serve(): Promise<Site> {
  const server = createServer((request, response) => {
    const body = pages[(request.url ?? '/').split('?')[0] ?? '/']
    if (body === undefined) {
      response.writeHead(404).end()
      return
    }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    response.end(body)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('the page server has no port')
  return {
    url: (path) => `http://127.0.0.1:${address.port}${path}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}
