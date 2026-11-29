// A small server on 127.0.0.1 for one child process: it serves the pages, keeps what the page reported it heard, and
// fires a case's trigger from inside the request that reports the trigger's event, before it answers.

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { HeardEvent } from './types.ts'
import { createServer } from 'node:http'

export type PageRoute = (url: URL) => { body: string; type?: string; headers?: Record<string, string> } | undefined

export type ProbeServer = {
  readonly origin: string
  readonly heard: HeardEvent[]
  readonly requests: { path: string; at: string }[]
  readonly reports: unknown[]
  /** Called with each heard event, inside its request, before the server answers it. */
  onHeard(listener: (event: HeardEvent) => void): void
  close(): Promise<void>
}

export async function startServer(route: PageRoute): Promise<ProbeServer> {
  const heard: HeardEvent[] = []
  const requests: { path: string; at: string }[] = []
  const reports: unknown[] = []
  const listeners: ((event: HeardEvent) => void)[] = []

  const server = createServer((request, response) => {
    void handle(request, response).catch((error: unknown) => {
      response.statusCode = 500
      response.end(String(error))
    })
  })

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    requests.push({ path: url.pathname + url.search, at: new Date().toISOString() })
    if (request.method === 'POST' && (url.pathname === '/heard' || url.pathname === '/report')) {
      const body = await readBody(request)
      const parsed: unknown = JSON.parse(body)
      if (url.pathname === '/report') reports.push(parsed)
      else {
        const event = parsed as HeardEvent
        heard.push(event)
        for (const listener of listeners) listener(event)
      }
      response.setHeader('content-type', 'text/plain')
      response.end('ok')
      return
    }
    if (url.pathname === '/delay') {
      const ms = Number(url.searchParams.get('ms') ?? '0')
      await new Promise((resolve) => setTimeout(resolve, ms))
      response.setHeader('content-type', 'text/plain')
      response.setHeader('access-control-allow-origin', '*')
      response.end('late')
      return
    }
    if (url.pathname === '/download') {
      response.setHeader('content-type', 'application/octet-stream')
      response.setHeader('content-disposition', 'attachment; filename="probe.txt"')
      response.end('probe download')
      return
    }
    const page = route(url)
    if (page === undefined) {
      response.statusCode = 404
      response.end('not found')
      return
    }
    response.setHeader('content-type', page.type ?? 'text/html; charset=utf-8')
    response.setHeader('cache-control', 'no-store')
    for (const [name, value] of Object.entries(page.headers ?? {})) response.setHeader(name, value)
    response.end(page.body)
  }

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as AddressInfo
  return {
    origin: `http://127.0.0.1:${address.port}`,
    heard,
    requests,
    reports,
    onHeard(listener) {
      listeners.push(listener)
    },
    async close() {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    request.on('error', reject)
  })
}
