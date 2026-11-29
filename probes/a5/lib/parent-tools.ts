import type { ChildProcess } from 'node:child_process'
import type { AddressInfo } from 'node:net'
import type { Page } from 'playwright'
import { fork, spawn } from 'node:child_process'
import { connect, createServer } from 'node:net'
import { homedir, networkInterfaces, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { firstLine, pathOf, within } from './record.ts'

// What the parent, the program that launched the browser, uses to drive the child and to hear the page.

export type Reply = { id: number; ok: boolean; value?: unknown; error?: string }

const childPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'raw', 'child.ts')

export class Child {
  readonly process: ChildProcess
  readonly #waiting = new Map<number, (reply: Reply) => void>()
  #next = 1
  exited = false

  constructor() {
    this.process = fork(childPath, [], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'], serialization: 'json' })
    this.process.on('message', (reply: Reply) => {
      const resolve = this.#waiting.get(reply.id)
      this.#waiting.delete(reply.id)
      resolve?.(reply)
    })
    this.process.on('exit', () => {
      this.exited = true
      for (const resolve of this.#waiting.values()) resolve({ id: 0, ok: false, error: 'the child exited' })
      this.#waiting.clear()
    })
  }

  run(step: string, args: Record<string, string> = {}, ms = 25_000): Promise<Reply> {
    const id = this.#next++
    return new Promise((resolve) => {
      if (this.exited) return resolve({ id, ok: false, error: 'the child had exited' })
      const timer = setTimeout(() => {
        this.#waiting.delete(id)
        resolve({ id, ok: false, error: `no answer in ${ms} ms` })
      }, ms)
      this.#waiting.set(id, (reply) => {
        clearTimeout(timer)
        resolve(reply)
      })
      try {
        this.process.send({ id, step, args })
      } catch (error) {
        clearTimeout(timer)
        this.#waiting.delete(id)
        resolve({ id, ok: false, error: firstLine(error) })
      }
    })
  }

  async kill(): Promise<void> {
    if (this.exited) return
    const exited = new Promise<void>((resolve) => this.process.once('exit', () => resolve()))
    this.process.kill('SIGKILL')
    await within(5000, exited)
  }
}

export function show(reply: Reply): string {
  if (!reply.ok) return `error: ${reply.error ?? 'unknown'}`
  return typeof reply.value === 'string' ? reply.value : JSON.stringify(reply.value)
}

/** Everything the parent's listeners heard, in order. A step reads what arrived since its mark. */
export class Heard {
  readonly lines: string[] = []

  add(line: string): void {
    this.lines.push(line)
  }

  mark(): number {
    return this.lines.length
  }

  since(mark: number, prefixes: readonly string[] = []): string {
    const got = this.lines.slice(mark).filter((line) => prefixes.length === 0 || prefixes.some((prefix) => line.startsWith(prefix)))
    return got.length === 0 ? 'nothing' : [...new Set(got)].join(' ').slice(0, 400)
  }
}

export function listen(page: Page, label: string, heard: Heard): void {
  page.on('framenavigated', (frame) => {
    if (frame === page.mainFrame()) heard.add(`nav:${label}:${pathOf(frame.url())}`)
  })
  page.on('console', (message) => heard.add(`console:${label}:${message.text()}`))
  page.on('request', (request) => heard.add(`request:${label}:${pathOf(request.url())}`))
  page.on('download', (download) => heard.add(`download:${label}:${download.suggestedFilename()}`))
  page.on('popup', (popup) => heard.add(`popup:${label}:${pathOf(popup.url())}`))
  page.on('crash', () => heard.add(`crash:${label}`))
  page.on('close', () => heard.add(`close:${label}`))
  page.on('pageerror', (error) => heard.add(`pageerror:${label}:${error.message}`))
}

/** Whether the page still runs script: a dialog nobody answered holds it. */
export async function blocked(page: Page): Promise<string> {
  const answered = await within(3000, page.evaluate(() => 1))
  if (answered.state === 'done') return 'answers'
  if (answered.state === 'hung') return 'held by an open dialog'
  return `error: ${answered.error}`
}

export async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const port = (server.address() as AddressInfo).port
  await new Promise<void>((resolve) => server.close(() => resolve()))
  return port
}

export function externalAddress(): string | undefined {
  for (const list of Object.values(networkInterfaces())) {
    for (const address of list ?? []) if (address.family === 'IPv4' && !address.internal) return address.address
  }
  return undefined
}

/** Tries a TCP connection and says what happened. */
export function tcpReach(host: string, port: number): Promise<string> {
  return new Promise((resolve) => {
    const socket = connect({ host, port })
    const timer = setTimeout(() => {
      socket.destroy()
      resolve('no answer')
    }, 2000)
    socket.on('connect', () => {
      clearTimeout(timer)
      socket.destroy()
      resolve('connected')
    })
    socket.on('error', (error) => {
      clearTimeout(timer)
      resolve(`refused (${String(Reflect.get(error, 'code'))})`)
    })
  })
}

/** Whether a port is open on the machine's own network address, not only on loopback. */
export async function reachFromNetwork(port: number): Promise<string> {
  const address = externalAddress()
  if (address === undefined) return 'no network address on this machine'
  return `from the machine's network address: ${await tcpReach(address, port)}`
}

/** A path with the machine's own folders and random ids written as names, for a table cell. */
export function normalizePath(path: string): string {
  let text = path
  const runtime = process.env.XDG_RUNTIME_DIR
  if (runtime !== undefined && runtime !== '') text = text.split(runtime).join('$XDG_RUNTIME_DIR')
  text = text.split(tmpdir()).join('$TMPDIR').split(homedir()).join('~')
  return text.replace(/[0-9a-f]{12,}/g, '<id>').replace(/pw-[0-9a-f]{8}/g, 'pw-<user hash>')
}

export function collect(command: string, args: readonly string[], timeoutMs = 20_000): Promise<string> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    let output = ''
    child.stdout.on('data', (chunk: Buffer) => { output += chunk.toString('utf8') })
    child.stderr.on('data', (chunk: Buffer) => { output += chunk.toString('utf8') })
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs)
    child.on('close', () => { clearTimeout(timer); resolve(output.trim()) })
    child.on('error', (error) => { clearTimeout(timer); resolve(`could not run ${command}: ${firstLine(error)}`) })
  })
}
