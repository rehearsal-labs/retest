import { chmodSync, mkdirSync, openSync, read as readFrom, readFileSync, renameSync } from 'node:fs'
import { connect } from 'node:net'
import { userInfo } from 'node:os'
import { dirname } from 'node:path'

// Runs as a second user of the machine, who owns nothing of the run. It tries one way in and prints one JSON line.
// It never closes a browser it reached; it only exits.

type Payload = { kind: string; engine?: string; endpoint?: string; marker?: string; url?: string; path?: string; from?: string; to?: string; method?: string }

function print(value: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify({ user: userInfo().username, ...value })}\n`)
}

function codeOf(error: unknown): string {
  if (error instanceof Error) {
    const code = Reflect.get(error, 'code')
    return typeof code === 'string' ? code : error.message.split('\n')[0]?.slice(0, 200) ?? 'error'
  }
  return String(error)
}

setTimeout(() => {
  print({ ok: false, error: 'the attempt ran out of time' })
  process.exit(0)
}, 30_000).unref()

const payload = JSON.parse(Buffer.from(process.argv[2] ?? '', 'base64').toString('utf8')) as Payload

async function socket(path: string): Promise<void> {
  await new Promise<void>((resolve) => {
    const connection = connect(path)
    connection.on('connect', () => {
      print({ ok: true, connected: true })
      connection.destroy()
      resolve()
    })
    connection.on('error', (error) => {
      print({ ok: false, connected: false, code: codeOf(error) })
      resolve()
    })
  })
}

async function playwright(): Promise<void> {
  const library = await import('playwright-core')
  const engine = payload.engine ?? 'chromium'
  const type = engine === 'firefox' ? library.firefox : engine === 'webkit' ? library.webkit : library.chromium
  try {
    const browser = payload.method === 'cdp'
      ? await type.connectOverCDP(payload.endpoint ?? '', { timeout: 10_000 })
      : await type.connect(payload.endpoint ?? '', { timeout: 10_000 })
    const pages = browser.contexts().flatMap((context) => context.pages())
    const marked = pages.find((page) => page.url().includes(payload.marker ?? 'raw=1'))
    let cookie: boolean | null = null
    if (marked !== undefined) cookie = await marked.evaluate(() => document.cookie.includes('probe_cookie'))
    let opened = false
    try {
      const page = await browser.newPage()
      opened = true
      await page.close()
    } catch {
      opened = false
    }
    print({ ok: true, connected: true, contexts: browser.contexts().length, pages: pages.length, sawRawPage: marked !== undefined, readCookie: cookie, openedPage: opened })
  } catch (error) {
    print({ ok: false, connected: false, code: codeOf(error) })
  }
  process.exit(0)
}

async function http(): Promise<void> {
  try {
    const response = await fetch(payload.url ?? '')
    const text = await response.text()
    print({ ok: true, status: response.status, debuggerUrl: text.includes('webSocketDebuggerUrl') })
  } catch (error) {
    print({ ok: false, code: codeOf(error) })
  }
}

// Sends one protocol command over a WebSocket: Chrome's protocol to a browser, or Node's inspector to a process.
async function protocol(): Promise<void> {
  let url = payload.url ?? ''
  try {
    if (url.startsWith('http')) {
      const listed = await (await fetch(url)).json() as unknown
      const first = Array.isArray(listed) ? listed[0] : listed
      url = String(Reflect.get(Object(first), 'webSocketDebuggerUrl'))
    }
  } catch (error) {
    print({ ok: false, step: 'list', code: codeOf(error) })
    return
  }
  await new Promise<void>((resolve) => {
    const socket = new WebSocket(url)
    socket.addEventListener('open', () => socket.send(JSON.stringify({ id: 1, method: payload.method, params: payload.method === 'Runtime.evaluate' ? { expression: 'String(process.pid)' } : {} })))
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(String(event.data)) as { id?: number; result?: unknown; error?: unknown }
      if (message.id !== 1) return
      const result = JSON.stringify(message.result ?? message.error).slice(0, 160)
      print({ ok: message.error === undefined, method: payload.method, result })
      socket.close()
      resolve()
    })
    socket.addEventListener('error', () => {
      print({ ok: false, code: 'websocket error' })
      resolve()
    })
  })
}

function read(path: string): void {
  try {
    print({ ok: true, bytes: readFileSync(path).length })
  } catch (error) {
    print({ ok: false, code: codeOf(error) })
  }
}

// Opens the path for reading only, the right Windows gives every user on a named pipe, and waits for anything to read.
async function openRead(path: string): Promise<void> {
  let descriptor: number
  try {
    descriptor = openSync(path, 'r')
  } catch (error) {
    print({ ok: false, code: codeOf(error) })
    return
  }
  const buffer = Buffer.alloc(4096)
  const received = await new Promise<string>((resolve) => {
    const timer = setTimeout(() => resolve('nothing in 3 s'), 3000)
    readFrom(descriptor, buffer, 0, buffer.length, null, (error, bytes) => {
      clearTimeout(timer)
      resolve(error === null ? `${bytes} bytes` : `read failed: ${codeOf(error)}`)
    })
  })
  print({ ok: true, opened: 'for reading', received })
  // Closing a pipe handle while its read still waits blocks on Windows, so the attempt exits with the read open.
  process.exit(0)
}

function rename(from: string, to: string): void {
  try {
    renameSync(from, to)
    print({ ok: true, renamed: true })
  } catch (error) {
    print({ ok: false, code: codeOf(error) })
  }
}

// Makes a folder before the run makes it, open to everyone: the folder an attacker would leave in /tmp.
function squat(path: string): void {
  try {
    mkdirSync(path, { recursive: true })
    chmodSync(path, 0o777)
    chmodSync(dirname(path), 0o777)
    print({ ok: true, made: path })
  } catch (error) {
    print({ ok: false, code: codeOf(error) })
  }
}

if (payload.kind === 'whoami') print({ ok: true })
else if (payload.kind === 'socket') await socket(payload.path ?? '')
else if (payload.kind === 'playwright') await playwright()
else if (payload.kind === 'http') await http()
else if (payload.kind === 'protocol') await protocol()
else if (payload.kind === 'read') read(payload.path ?? '')
else if (payload.kind === 'open-read') await openRead(payload.path ?? '')
else if (payload.kind === 'rename') rename(payload.from ?? '', payload.to ?? '')
else if (payload.kind === 'squat') squat(payload.path ?? '')
else print({ ok: false, error: `unknown attempt ${payload.kind}` })
process.exit(0)
