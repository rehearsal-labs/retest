import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Answer, Payment } from './shop.ts'
import { readFile, readdir } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import { parseArgs } from 'node:util'
import { products, Shop } from './shop.ts'

const { values } = parseArgs({ options: { port: { type: 'string', default: '4310' } } })
const port = Number(values.port)
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`--port takes a port number, received ${values.port}`)

const publicFolder = join(import.meta.dirname, 'public')
const assetsFolder = join(publicFolder, 'assets')
const pages = { home: 'index.html', cart: 'cart.html', checkout: 'checkout.html', orders: 'orders.html', order: 'order.html' } as const
const contentTypes: Readonly<Record<string, string>> = { css: 'text/css; charset=utf-8', js: 'text/javascript; charset=utf-8', svg: 'image/svg+xml' }

const shop = new Shop()

const server = createServer((request, response) => {
  handle(request, response).catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`)
    if (!response.headersSent) json(response, { status: 500, body: { error: 'Something went wrong.' } })
    else response.end()
  })
})

server.listen(port, '127.0.0.1', () => {
  process.stdout.write(`Lamp shop at http://127.0.0.1:${port}/\n`)
})

async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const url = new URL(request.url ?? '/', 'http://shop.local')
  const method = request.method ?? 'GET'
  const session = shop.open(cookie(request, 'sid'))
  response.setHeader('Set-Cookie', `sid=${session}; Path=/; HttpOnly; SameSite=Lax`)
  response.setHeader('Cache-Control', 'no-store')
  response.setHeader('Vary', 'Accept')
  response.on('finish', () => process.stdout.write(`${method} ${url.pathname} ${response.statusCode}\n`))

  const path = url.pathname
  const wantsJson = (request.headers.accept ?? '').includes('application/json')
  const asset = /^\/assets\/([\w.-]+)$/.exec(path)?.[1]
  const orderId = /^\/orders\/(\d+)$/.exec(path)?.[1]
  const cartItem = /^\/cart\/items\/([\w-]+)$/.exec(path)?.[1]

  if (method === 'GET' && asset !== undefined) return file(response, asset)
  if (method === 'GET' && path === '/') return page(response, 'home')
  if (method === 'GET' && path === '/checkout') return page(response, 'checkout')
  if (method === 'GET' && path === '/products') return json(response, { status: 200, body: products })
  if (method === 'GET' && path === '/cart') return wantsJson ? json(response, { status: 200, body: shop.cart(session) }) : page(response, 'cart')
  if (method === 'POST' && path === '/cart/items') {
    const { productId } = await body<{ productId: string }>(request)
    return json(response, shop.add(session, productId))
  }
  if (method === 'PUT' && cartItem !== undefined) {
    const { quantity } = await body<{ quantity: number }>(request)
    return json(response, shop.setQuantity(session, cartItem, quantity))
  }
  if (method === 'GET' && path === '/orders') return wantsJson ? json(response, { status: 200, body: shop.orders(session) }) : page(response, 'orders')
  if (method === 'POST' && path === '/orders') return json(response, shop.pay(session, await body<Payment>(request)))
  if (method === 'GET' && orderId !== undefined) {
    if (!wantsJson) return page(response, 'order')
    const order = shop.order(session, Number(orderId))
    return json(response, order === undefined ? { status: 404, body: { error: 'We could not find this order.' } } : { status: 200, body: order })
  }
  json(response, { status: 404, body: { error: 'Not found.' } })
}

function cookie(request: IncomingMessage, name: string): string | undefined {
  for (const pair of (request.headers.cookie ?? '').split(';')) {
    const [key, value] = pair.trim().split('=')
    if (key === name && value !== undefined) return value
  }
  return undefined
}

async function body<Shape>(request: IncomingMessage): Promise<Shape> {
  return JSON.parse(await text(request)) as Shape
}

function json(response: ServerResponse, { status, body }: Answer): void {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  response.end(JSON.stringify(body))
}

// Pages and scripts are read on every request, so a change to them shows on the next load.
async function page(response: ServerResponse, name: keyof typeof pages): Promise<void> {
  const html = await readFile(join(publicFolder, pages[name]), 'utf8')
  response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
  response.end(html)
}

async function file(response: ServerResponse, name: string): Promise<void> {
  const type = contentTypes[name.split('.').pop() ?? '']
  const known = await readdir(assetsFolder)
  if (type === undefined || !known.includes(name)) return json(response, { status: 404, body: { error: 'Not found.' } })
  const content = await readFile(join(assetsFolder, name), 'utf8')
  response.writeHead(200, { 'Content-Type': type })
  response.end(content)
}
