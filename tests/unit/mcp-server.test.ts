import type { ClientAnswer } from '../../src/session/client.ts'
import type { SessionCall } from '../../src/session/wire.ts'
import type { Guide } from '../../src/mcp/guide.ts'
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { readTopic, topicNames } from '../../src/cli/init/skill.ts'
import { callTool, initialized, legacyRevision, modernMeta, modernRevision, openAnswer, serve } from './mcp-fakes.ts'
import { keptRunAnswer } from './session-run-fixtures.ts'

// The protocol of `retest mcp`, spoken to the server over a fake session client: the handshake of each revision it
// accepts, 2026-07-28 with no handshake, the messages it cannot read, a cancelled call and the guide's resources.

const capabilities = { tools: {}, resources: {} }
const serverInfo = { name: 'retest', version: '0.0.0' }

describe('the handshake', () => {
  for (const revision of ['2025-11-25', '2025-06-18', '2024-11-05']) {
    test(`initialize in ${revision} is answered in ${revision}, with the tools, the resources and the skill as instructions`, async () => {
      const served = serve()
      served.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: revision, capabilities: {}, clientInfo: { name: 'a test', version: '1.0.0' } } })
      assert.deepEqual(await served.result(1), { protocolVersion: revision, capabilities, serverInfo, instructions: readTopic(undefined) })
      served.send({ jsonrpc: '2.0', method: 'notifications/initialized' })
      served.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
      const listed = await served.result(2)
      assert.deepEqual(Object.keys(listed), ['tools'], 'a handshake revision gets no resultType and no cache fields')
      assert.equal(served.written.length, 2, 'the notification is not answered')
    })
  }

  test('a revision it does not speak, 2025-03-26 among them, is offered 2025-11-25', async () => {
    for (const revision of ['2025-03-26', '2099-01-01', modernRevision]) {
      const served = serve()
      served.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: revision, capabilities: {}, clientInfo: { name: 'a test', version: '1.0.0' } } })
      assert.equal((await served.result(1))['protocolVersion'], legacyRevision, revision)
    }
  })

  test('the instructions say to fix the app and never change a check', async () => {
    const served = serve()
    served.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: legacyRevision, capabilities: {}, clientInfo: { name: 'a test', version: '1.0.0' } } })
    const instructions = (await served.result(1))['instructions']
    assert.equal(typeof instructions, 'string')
    assert.match(String(instructions), /Never change a check to get green\./)
    assert.match(String(instructions), /stop and report instead/)
  })

  test('a ping is answered before and after initialize, and a second initialize is refused', async () => {
    const served = serve()
    served.send({ jsonrpc: '2.0', id: 'p1', method: 'ping' })
    assert.deepEqual(await served.result('p1'), {})
    served.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: legacyRevision, capabilities: {}, clientInfo: { name: 'a test', version: '1.0.0' } } })
    await served.result(1)
    served.send({ jsonrpc: '2.0', id: 'p2', method: 'ping' })
    assert.deepEqual(await served.result('p2'), {})
    served.send({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: legacyRevision, capabilities: {}, clientInfo: { name: 'a test', version: '1.0.0' } } })
    assert.equal((await served.error(2)).code, -32600)
  })

  test('initialize without a version is refused, and so is a request before initialize that names no version', async () => {
    const served = serve()
    served.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })
    assert.equal((await served.error(1)).code, -32602)
    served.send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'open', arguments: {} } })
    const refused = await served.error(2)
    assert.equal(refused.code, -32602)
    assert.match(refused.message, /Send initialize first, or name the version\./)
    assert.deepEqual(served.calls, [], 'nothing reached the session client')
  })

  test('after initialize the process keeps its revision: discovery is not one of its methods', async () => {
    const served = await initialized()
    served.send({ jsonrpc: '2.0', id: 1, method: 'server/discover', params: { _meta: modernMeta } })
    assert.equal((await served.error(1)).code, -32601)
  })
})

describe('2026-07-28, with no handshake', () => {
  test('server/discover gives the version, the capabilities, the instructions and how long to keep them', async () => {
    const served = serve()
    served.send({ jsonrpc: '2.0', id: 'd', method: 'server/discover', params: { _meta: modernMeta } })
    assert.deepEqual(await served.result('d'), {
      resultType: 'complete',
      supportedVersions: [modernRevision],
      capabilities,
      instructions: readTopic(undefined),
      ttlMs: 0,
      cacheScope: 'public',
      _meta: { 'io.modelcontextprotocol/serverInfo': serverInfo },
    })
  })

  test('a version it does not speak is refused with the versions it does', async () => {
    const served = serve()
    served.send({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: { ...modernMeta, 'io.modelcontextprotocol/protocolVersion': '2099-01-01' } } })
    assert.deepEqual(await served.error(1), { code: -32022, message: 'Unsupported protocol version', data: { supported: [modernRevision], requested: '2099-01-01' } })
  })

  test('a request without its client capabilities is refused, and 2026-07-28 has no ping', async () => {
    const served = serve()
    served.send({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: { 'io.modelcontextprotocol/protocolVersion': modernRevision } } })
    assert.equal((await served.error(1)).code, -32602)
    served.send({ jsonrpc: '2.0', id: 2, method: 'ping', params: { _meta: modernMeta } })
    assert.equal((await served.error(2)).code, -32601)
  })

  test('each result says it is complete and names the server, and a list says how long to keep it', async () => {
    const served = serve()
    served.send({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: modernMeta } })
    const listed = await served.result(1)
    assert.deepEqual([listed['resultType'], listed['ttlMs'], listed['cacheScope'], listed['_meta']], ['complete', 0, 'public', { 'io.modelcontextprotocol/serverInfo': serverInfo }])
    assert.equal(Array.isArray(listed['tools']) ? listed['tools'].length : 0, 5)
    const called = await callTool(served, 2, 'open', { app: 'web' }, modernMeta)
    assert.deepEqual([called.result['resultType'], called.result['_meta'], called.isError], ['complete', { 'io.modelcontextprotocol/serverInfo': serverInfo }, false])
    assert.equal('ttlMs' in called.result, false, 'a tool call is not kept')
  })

  test('a resource that is not there is -32602 here, and -32002 in the handshake revisions', async () => {
    const modern = serve()
    modern.send({ jsonrpc: '2.0', id: 1, method: 'resources/read', params: { uri: 'retest://guide/nothing', _meta: modernMeta } })
    assert.deepEqual(await modern.error(1), { code: -32602, message: 'Resource not found: retest://guide/nothing. The guide\'s resources are listed by resources/list.', data: { uri: 'retest://guide/nothing' } })
    const legacy = await initialized()
    legacy.send({ jsonrpc: '2.0', id: 1, method: 'resources/read', params: { uri: 'retest://guide/nothing' } })
    const refused = await legacy.error(1)
    assert.deepEqual([refused.code, refused.data], [-32002, { uri: 'retest://guide/nothing' }])
  })
})

describe('messages it cannot read', () => {
  test('each gets the standard error, under its id when the id can be read, and the server goes on', async () => {
    const served = await initialized()
    const lines: [string, number, unknown][] = [
      ['this is not JSON', -32700, undefined],
      ['[{"jsonrpc":"2.0","id":1,"method":"ping"}]', -32600, undefined],
      ['{"jsonrpc":"1.0","id":3,"method":"ping"}', -32600, 3],
      ['{"jsonrpc":"2.0","id":null,"method":"ping"}', -32600, undefined],
      ['{"jsonrpc":"2.0","id":4.5,"method":"ping"}', -32600, undefined],
      ['{"jsonrpc":"2.0","id":5,"method":"tools/list","params":[1]}', -32602, 5],
      ['{"jsonrpc":"2.0","id":6,"method":"prompts/list"}', -32601, 6],
      ['{"jsonrpc":"2.0","id":7,"method":"tools/list","params":{"cursor":"page-2"}}', -32602, 7],
      ['{"jsonrpc":"2.0","id":8,"method":"tools/call","params":{"name":"click","arguments":{}}}', -32602, 8],
      ['"just text"', -32600, undefined],
    ]
    for (const [line, code, id] of lines) {
      const before = served.written.length
      served.line(line)
      assert.equal(served.written.length, before + 1, line)
      const answer = served.written.at(-1)
      const error = answer?.['error']
      assert.ok(error !== null && typeof error === 'object' && 'code' in error && error.code === code, `${line}: ${JSON.stringify(answer)}`)
      assert.equal(answer?.['id'], id, line)
      assert.equal(answer !== undefined && 'id' in answer, id !== undefined, `${line}: an id it could not read is left out`)
    }
    served.send({ jsonrpc: '2.0', id: 9, method: 'ping' })
    assert.deepEqual(await served.result(9), {})
    assert.ok(served.logs.length > 0, 'a line it could not read is logged')
    assert.ok(served.logs.every((line) => !line.includes('this is not JSON') && !line.includes('just text')), 'the log names no message content')
  })

  test('an unknown tool is a protocol error that names the tools', async () => {
    const served = await initialized()
    served.send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'click', arguments: {} } })
    assert.equal((await served.error(1)).message, 'Invalid params: Unknown tool: click. The tools are run, open, look, try, close.')
  })

  test('a blank line, a response and a notification nobody handles get nothing', async () => {
    const served = await initialized()
    served.line('')
    served.line('   ')
    served.send({ jsonrpc: '2.0', id: 'x', result: {} })
    served.send({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: 1, progress: 1 } })
    served.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'never-sent' } })
    served.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: 'bad' })
    assert.equal(served.written.length, 1, 'only the initialize was answered')
  })
})

describe('calls that run side by side, and a cancelled one', () => {
  test('a cancelled call is never answered, the others are, and the call itself had already gone to the holder', async () => {
    const release = Promise.withResolvers<ClientAnswer>()
    const served = await initialized({ answers: (call) => (call.call === 'open' ? release.promise : { ok: true, answer: { session: { id: 's1', ending: 'ended' }, holderEnding: true } }) })
    served.send({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'open', arguments: {} } })
    served.send({ jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'close', arguments: { session: 's1' } } })
    assert.equal((await served.result(11))['isError'], undefined)
    served.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 10, reason: 'the person stopped it' } })
    release.resolve({ ok: true, answer: openAnswer })
    served.send({ jsonrpc: '2.0', id: 12, method: 'ping' })
    await served.result(12)
    await served.server.end()
    assert.deepEqual(served.calls.map((call) => call.call), ['open', 'close'])
    assert.equal(served.written.some((message) => message['id'] === 10), false, 'request 10 got no answer')
  })

  test('a cancelled call is stopped in the holder: the signal the session client got for it aborts', async () => {
    const served = await initialized({ answers: (_call, options) => new Promise((resolve) => options.signal?.addEventListener('abort', () => resolve({ ok: true, answer: openAnswer }), { once: true })) })
    served.send({ jsonrpc: '2.0', id: 20, method: 'tools/call', params: { name: 'try', arguments: { line: 'await new Promise(() => {})' } } })
    while (served.signals.length === 0) await new Promise((resolve) => setImmediate(resolve))
    const [signal] = served.signals
    assert.equal(signal?.aborted, false, 'the call runs with a signal of its own')
    served.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 20 } })
    assert.equal(signal?.aborted, true, 'the cancel stops the call, so its connection to the holder closes')
    served.send({ jsonrpc: '2.0', id: 21, method: 'ping' })
    await served.result(21)
    assert.equal(served.written.some((message) => message['id'] === 20), false, 'request 20 got no answer')
    await served.server.end()
  })

  test('as it ends, the server closes the sessions its own calls opened and kept, and none it did not', async () => {
    const answers = (call: SessionCall): ClientAnswer => {
      if (call.call === 'open') return { ok: true, answer: openAnswer }
      if (call.call === 'run') return { ok: true, answer: { ...keptRunAnswer, session: keptRunAnswer.session === null ? null : { ...keptRunAnswer.session, id: 's2' } } }
      if (call.call === 'close') return { ok: true, answer: { session: { id: call.args.session ?? 's1', ending: 'ended' }, holderEnding: false } }
      return { ok: true, answer: { sessions: [], holder: null } }
    }
    const served = await initialized({ answers })
    await callTool(served, 1, 'open', {})
    await callTool(served, 2, 'run', { file: 'tests/checkout.retest.ts', line: 3, keep: 'on-failure' })
    await callTool(served, 3, 'open', {})
    await callTool(served, 4, 'close', { session: 's1' })
    await served.server.end()
    assert.deepEqual(served.calls.slice(4), [{ call: 'close', args: { session: 's2' } }], 's1 was closed by the client already; s2 is the run\'s kept screen')
    assert.ok(served.logs.includes('retest mcp: closed session s2, which it opened, as it ended.'), served.logs.join('\n'))
  })

  test('an id still running is refused for a second request, and "1" and 1 are two ids', async () => {
    const release = Promise.withResolvers<ClientAnswer>()
    const served = await initialized({ answers: () => release.promise })
    served.send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'open', arguments: {} } })
    await Promise.resolve()
    served.send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'open', arguments: {} } })
    assert.equal((await served.error(1)).code, -32600)
    served.send({ jsonrpc: '2.0', id: '1', method: 'ping' })
    assert.deepEqual(await served.result('1'), {})
    await served.server.end()
    release.resolve({ ok: true, answer: openAnswer })
  })

  test('end stops waiting for every call, answers nothing more, and settles', async () => {
    const never = Promise.withResolvers<ClientAnswer>()
    const served = await initialized({ answers: () => never.promise })
    served.send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'open', arguments: {} } })
    await served.server.end()
    await served.server.ended
    served.send({ jsonrpc: '2.0', id: 2, method: 'ping' })
    assert.equal(served.written.length, 1, 'neither the call nor a later ping was answered')
  })
})

describe('the guide', () => {
  test('resources/list gives the main text and each topic of the skill, named and titled by the skill itself', async () => {
    const served = await initialized()
    served.send({ jsonrpc: '2.0', id: 1, method: 'resources/list' })
    const resources = (await served.result(1))['resources']
    assert.ok(Array.isArray(resources))
    assert.deepEqual(resources.map((each: unknown) => (each !== null && typeof each === 'object' && 'uri' in each ? each.uri : undefined)), ['retest://guide', ...topicNames().map((name) => `retest://guide/${name}`)])
    assert.deepEqual(resources[0], { uri: 'retest://guide', name: 'guide', title: 'Retest', mimeType: 'text/markdown' })
    assert.deepEqual(resources.find((each: unknown) => each !== null && typeof each === 'object' && 'name' in each && each.name === 'fix'), {
      uri: 'retest://guide/fix',
      name: 'fix',
      title: 'Fix a red test',
      description: 'A test is red. Find the cause, fix the app, see green.',
      mimeType: 'text/markdown',
    })
  })

  test('resources/read gives the text retest guide prints, for the main text and every topic', async () => {
    const served = await initialized()
    let id = 0
    for (const name of [undefined, ...topicNames()]) {
      id += 1
      const uri = name === undefined ? 'retest://guide' : `retest://guide/${name}`
      served.send({ jsonrpc: '2.0', id, method: 'resources/read', params: { uri } })
      assert.deepEqual(await served.result(id), { contents: [{ uri, mimeType: 'text/markdown', text: readTopic(name) }] }, uri)
    }
  })

  test('there are no resource templates', async () => {
    const served = await initialized()
    served.send({ jsonrpc: '2.0', id: 1, method: 'resources/templates/list' })
    assert.deepEqual(await served.result(1), { resourceTemplates: [] })
  })

  test('a skill that cannot be read is an internal error that says so, and is logged', async () => {
    const missing = (): never => {
      throw new Error("Retest's skill could not be read from /gone: ENOENT. Install Retest again.")
    }
    const guide: Guide = { instructions: missing, resources: missing, read: missing }
    const served = serve({ guide })
    served.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: legacyRevision, capabilities: {}, clientInfo: { name: 'a test', version: '1.0.0' } } })
    assert.deepEqual(await served.error(1), { code: -32603, message: "Retest's skill could not be read from /gone: ENOENT. Install Retest again." })
    assert.match(served.logs.join('\n'), /could not be read/)
  })
})
