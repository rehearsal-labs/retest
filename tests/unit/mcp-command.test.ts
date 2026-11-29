import type { CliDependencies } from '../../src/cli/command.ts'
import type { ConnectSession } from '../../src/cli/commands/session.ts'
import type { Terminal } from '../../src/cli/terminal.ts'
import type { SessionClientOptions } from '../../src/session/client.ts'
import type { SessionCall } from '../../src/session/wire.ts'
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, test } from 'node:test'
import { mcpCommandWith } from '../../src/cli/commands/mcp.ts'
import { UsageError } from '../../src/cli/errors.ts'
import { isPlainObject } from '../../src/protocol/schema.ts'
import { tempFolder } from '../support/temp-folder.ts'
import { openAnswer } from './mcp-fakes.ts'
import { capture } from './reporters-fixtures.ts'

// `retest mcp` as a command, over streams in place of standard input and output, and a fake session client: what it
// reads, the only thing it writes to standard output, what it says on standard error, and when it ends.

type Started = {
  readonly input: PassThrough
  readonly lines: string[]
  readonly stderr: ReturnType<typeof capture>
  readonly clients: SessionClientOptions[]
  readonly calls: SessionCall[]
  readonly abort: AbortController
  readonly done: Promise<number>
  /** The message on standard output that answers `id`, once it is written. */
  answer(id: number): Promise<Readonly<Record<string, unknown>>>
}

function project(files: Readonly<Record<string, string>> = { 'retest.config.ts': 'export default {}\n' }): string {
  const root = tempFolder('retest-mcp-command-')
  for (const [name, text] of Object.entries(files)) writeFileSync(join(root, name), text)
  return root
}

function start(cwd: string, args: readonly string[] = []): Started {
  const input = new PassThrough()
  const lines: string[] = []
  const waiting = new Map<number, (message: Readonly<Record<string, unknown>>) => void>()
  let pending = ''
  const stdout: Terminal = {
    isTTY: false,
    write(text: string) {
      pending += text
      const parts = pending.split('\n')
      pending = parts.pop() ?? ''
      for (const line of parts) {
        lines.push(line)
        const message: unknown = JSON.parse(line)
        assert.ok(isPlainObject(message) && message['jsonrpc'] === '2.0', `standard output holds only messages: ${line}`)
        const id = message['id']
        if (typeof id === 'number') waiting.get(id)?.(message)
      }
      return true
    },
  }
  const stderr = capture()
  const clients: SessionClientOptions[] = []
  const calls: SessionCall[] = []
  const connect: ConnectSession = async (options) => {
    clients.push(options)
    return {
      call: async (call) => {
        calls.push(call)
        return { ok: true, answer: openAnswer }
      },
    }
  }
  const abort = new AbortController()
  const dependencies = fakeDependencies(cwd, stdout, stderr, abort.signal)
  const done = mcpCommandWith({ input: () => input, connect }).run(args, dependencies)
  const answer = (id: number): Promise<Readonly<Record<string, unknown>>> => {
    const found = lines.map((line): unknown => JSON.parse(line)).find((message) => isPlainObject(message) && message['id'] === id)
    if (isPlainObject(found)) return Promise.resolve(found)
    return new Promise((resolve) => waiting.set(id, resolve))
  }
  return { input, lines, stderr, clients, calls, abort, done, answer }
}

function fakeDependencies(cwd: string, stdout: Terminal, stderr: ReturnType<typeof capture>, signal: AbortSignal): CliDependencies {
  const unexpected = (): never => {
    throw new Error('retest mcp reaches nothing but its client.')
  }
  return {
    runFiles: unexpected,
    collectFiles: unexpected,
    loadConfig: unexpected,
    resolveExecutable: unexpected,
    launchBrowser: unexpected,
    probeReady: unexpected,
    startAppServer: unexpected,
    runInstall: unexpected,
    version: '0.0.0',
    stdout,
    stderr,
    prompt: { isTTY: false, ask: unexpected },
    env: { TEST_PASSWORD: 'stays-in-this-environment' },
    cwd,
    signal,
  }
}

const initialize = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'a test', version: '1.0.0' } } }

function lineOf(message: unknown, ending = '\n'): string {
  return `${JSON.stringify(message)}${ending}`
}

describe('retest mcp', () => {
  test('answers each message on a line of standard output, says it started on standard error, and ends with 0 when its input ends, closing the session it opened', async () => {
    const cwd = project()
    const served = start(cwd)
    served.input.write(lineOf(initialize, '\r\n'))
    served.input.write(lineOf({ jsonrpc: '2.0', method: 'notifications/initialized' }))
    served.input.write(lineOf({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'open', arguments: { app: 'web' } } }).slice(0, 20))
    served.input.write(lineOf({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'open', arguments: { app: 'web' } } }).slice(20))
    assert.equal((await served.answer(1))['id'], 1, 'a line that ends in CRLF is read')
    const opened = await served.answer(2)
    assert.ok(isPlainObject(opened['result']), 'a message split across two writes is read whole')
    served.input.end()
    assert.equal(await served.done, 0)
    assert.equal(served.lines.length, 2, 'one line for each request, and none for the notification')
    assert.deepEqual(served.calls, [{ call: 'open', args: { app: 'web' } }, { call: 'close', args: { session: 's1' } }], 'the session it opened is closed as its input ends')
    assert.equal(served.clients.length, 1)
    assert.equal(served.clients[0]?.config, join(cwd, 'retest.config.ts'), 'every call names the config of the folder it started in')
    assert.deepEqual(served.clients[0]?.env, { TEST_PASSWORD: 'stays-in-this-environment' }, 'a holder it starts gets its environment')
    assert.equal(served.stderr.text, `retest mcp 0.0.0: serving ${join(cwd, 'retest.config.ts')} on standard input and output.\nretest mcp: closed session s1, which it opened, as it ended.\n`)
  })

  test('--config names the config every call names', async () => {
    const cwd = project({ 'other.config.ts': 'export default {}\n' })
    const served = start(cwd, ['--config', 'other.config.ts'])
    served.input.write(lineOf(initialize))
    served.input.write(lineOf({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'open', arguments: {} } }))
    await served.answer(2)
    served.input.end()
    assert.equal(await served.done, 0)
    assert.equal(served.clients[0]?.config, join(cwd, 'other.config.ts'))
  })

  test("with no config it says so as it starts, and each tool answers the command line's sentence with no call", async () => {
    const served = start(project({}))
    served.input.write(lineOf(initialize))
    served.input.write(lineOf({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'open', arguments: {} } }))
    const answered = (await served.answer(2))['result']
    assert.deepEqual(answered, { content: [{ type: 'text', text: 'A session opens an app of the config. No retest.config.ts here. Run npx retest init to write one.' }], isError: true })
    served.input.end()
    assert.equal(await served.done, 0)
    assert.deepEqual([served.clients, served.calls], [[], []])
    assert.match(served.stderr.text, /retest mcp: A session opens an app of the config\. No retest\.config\.ts here\. Run npx retest init to write one\. Each tool says so until it is there\.\n$/)
  })

  test('an interrupt ends it with 130, and nothing more is written', async () => {
    const served = start(project())
    served.input.write(lineOf(initialize))
    await served.answer(1)
    served.abort.abort()
    assert.equal(await served.done, 130)
    served.input.write(lineOf({ jsonrpc: '2.0', id: 3, method: 'ping' }))
    assert.equal(served.lines.length, 1)
  })

  test('it takes no arguments but its options', async () => {
    await assert.rejects(start(project(), ['serve']).done, (error: unknown) => error instanceof UsageError && /mcp takes no arguments, and received serve\./.test(error.message))
  })
})
