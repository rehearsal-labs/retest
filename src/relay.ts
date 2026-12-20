import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import { urlSource } from './breaks.ts';
import { testAt, type Observations, type SeenAction, type SeenCheck, type SeenRequest, type TestEntry } from './record.ts';
import type { ReporterMessage } from './reporter.ts';
import type { Simulation, SourceLocation } from './types.ts';

const NETWORK = ['request', 'response', 'requestFinished', 'requestFailed'];
const ACTIONS = new Set(['click', 'dblclick', 'fill', 'press', 'type', 'check', 'uncheck', 'selectOption', 'tap', 'keyboardPress', 'keyboardType', 'keyboardInsertText']);
const READS = new Set(['isVisible', 'isHidden', 'isEnabled', 'isDisabled', 'isEditable', 'isChecked', 'textContent', 'innerText', 'innerHTML', 'getAttribute', 'inputValue', 'queryCount']);
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
// The WebSocket handshake makes these anew for the upstream socket. Every other upgrade header goes through unchanged.
const HANDSHAKE = new Set(['host', 'connection', 'upgrade', 'sec-websocket-key', 'sec-websocket-version', 'sec-websocket-extensions', 'sec-websocket-protocol']);
const SERVER_ERROR = { status: 500, headers: [{ name: 'content-type', value: 'application/json' }], body: '{"error":"Internal Server Error"}', isBase64: false };
const MAX_PAYLOAD = 512 * 1024 * 1024;
const OWN_PREFIX = 'retest@';

/** The parts of a Playwright protocol message the relay reads. */
interface Message {
  id?: number | string;
  guid?: string;
  method?: string;
  params?: Params;
  metadata?: { internal?: boolean; location?: SourceLocation };
  result?: { value?: number };
  error?: { error?: { name?: string } };
}
interface Params {
  type?: string;
  guid?: string;
  initializer?: { url?: string; method?: string; isNavigationRequest?: boolean; frame?: Ref; mainFrame?: Ref; request?: Ref; status?: number };
  selector?: string;
  state?: 'visible' | 'hidden' | 'attached' | 'detached';
  strict?: boolean;
  omitReturnValue?: boolean;
  expression?: string;
  isNot?: boolean;
  event?: string;
  enabled?: boolean;
  patterns?: unknown[];
  url?: string;
  request?: Ref;
  response?: Ref;
  page?: Ref;
}
interface Ref {
  guid: string;
}

/** What the relay keeps of a protocol object. */
interface WireObject {
  type: string;
  parent: string;
  url?: string | undefined;
  method?: string | undefined;
  navigation?: boolean | undefined;
  frame?: string | undefined;
  mainFrame?: string | undefined;
  request?: string | undefined;
  status?: number | undefined;
}
interface Request extends SeenRequest {
  context: string;
  closed?: true;
  /** The request a `failed-request` simulation answers with 500. */
  target?: { test: string; answered?: true };
}
type Call =
  | { check: { at: number; guid: string; params: Params; location?: SourceLocation } }
  | { wait: { at: number; selector: string; state: string; location?: SourceLocation } }
  | { fulfil: Request };
/** A passed page check, the frame it ran in, and the test's own saves that were still open when it passed. */
interface LastCheck {
  check: SeenCheck;
  frame: string;
  params: Params;
  saves: Request[];
}

/** One Playwright worker's socket and the upstream socket to Playwright's server. */
interface Connection {
  worker: number | undefined;
  client: WebSocket;
  server: WebSocket;
  pending: string[];
  queue: Promise<void>;
  objects: Map<string, WireObject>;
  calls: Map<number | string, Call>;
  contexts: Map<string, { patterns: unknown[]; ours?: unknown }>;
  /** Requests with no end yet, by guid. */
  requests: Map<string, Request>;
  own: Map<string, (answer: Message) => void>;
  /** The last passed page check in each context, by the context's guid. */
  lastChecks: Map<string, LastCheck>;
}

export interface Relay {
  /** For `PW_TEST_CONNECT_WS_ENDPOINT`. */
  endpoint: string;
  /** For Retest's reporter. */
  reporterEndpoint: string;
  seen: Observations;
  /** Resolves once the relay's own connection checks are done. */
  settled(): Promise<void>;
  close(): Promise<void>;
}

/** Starts the relay between the tests' Playwright and Playwright's server at `upstream`, applying `simulations` by test id. */
export async function startRelay(upstream: string, simulations: ReadonlyMap<string, Simulation>, cwd: string): Promise<Relay> {
  const token = randomBytes(16).toString('hex');
  const seen: Observations = { tests: [], steps: [], actions: [], pageChecks: [], reads: [], requests: [], unreachable: [], applied: new Map() };
  const connections = new Set<Connection>();
  const probes: Array<Promise<void>> = [];
  const counts = new Map<string, number>();
  const plans = [...simulations.values()];
  let waiters: Array<() => void> = [];
  let nextOwn = 0;
  let reporterCame = false;

  const sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD });
  const http = createServer((_request, response) => response.writeHead(404).end());
  http.on('upgrade', (request: IncomingMessage, socket, head) => {
    // Compared as text, so no path a stranger sends can throw.
    const path = request.url?.split('?')[0];
    if (path === `/${token}`) sockets.handleUpgrade(request, socket, head, (client) => onWorker(client, request));
    // The reporter connects before any worker starts. A later connection to its path is not the reporter.
    else if (path === `/${token}/reporter` && !reporterCame) {
      reporterCame = true;
      sockets.handleUpgrade(request, socket, head, onReporter);
    } else socket.destroy();
  });
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  const { port } = http.address() as AddressInfo;

  function onReporter(socket: WebSocket): void {
    socket.on('error', () => undefined);
    socket.on('message', (data) => {
      const message = parse<ReporterMessage>(data);
      if (message?.kind === 'finished') seen.finished = message;
      if (message?.kind === 'test') {
        // A test that begins again is a retry. Its steps, its simulation and the counts its simulation goes by start anew.
        if (seen.tests.some((entry) => entry.id === message.id)) {
          seen.steps = seen.steps.filter((step) => step.test !== message.id);
          seen.applied.delete(message.id);
          for (const key of counts.keys()) if (key.startsWith(`${message.id} `)) counts.delete(key);
        }
        seen.tests.push(withoutKind(message));
      }
      if (message?.kind === 'step') seen.steps.push(withoutKind(message));
      if (message?.kind === 'body') {
        const test = seen.tests.findLast((entry) => entry.id === message.test);
        if (test) Object.assign(test, message.from === undefined ? { to: message.to } : { from: message.from });
      }
      if (message?.kind === 'end') {
        const test = seen.tests.findLast((entry) => entry.id === message.test);
        if (test) {
          test.status = message.status;
          test.failurePhase = message.failurePhase;
          test.testBodyExecuted = message.testBodyExecuted;
          if (message.failure) test.failure = message.failure;
          test.ended = message.ended;
        }
      }
      for (const wake of waiters) wake();
      waiters = [];
    });
  }

  function onWorker(client: WebSocket, request: IncomingMessage): void {
    const headers: Record<string, string | string[]> = {};
    for (const [name, value] of Object.entries(request.headers)) if (value !== undefined && !HANDSHAKE.has(name)) headers[name] = value;
    // Playwright names each worker's artifacts folder `.playwright-artifacts-<worker index>`.
    const index = /\.playwright-artifacts-(\d+)/.exec(String(request.headers['x-playwright-launch-options'] ?? ''))?.[1];
    const server = new WebSocket(upstream, { headers, maxPayload: MAX_PAYLOAD });
    const conn: Connection = {
      worker: index === undefined ? undefined : Number(index),
      client,
      server,
      pending: [],
      queue: Promise.resolve(),
      objects: new Map(),
      calls: new Map(),
      contexts: new Map(),
      requests: new Map(),
      own: new Map(),
      lastChecks: new Map(),
    };
    connections.add(conn);
    // Playwright's server has no time limit on this handshake. Without one here, a worker could wait forever.
    const timer = setTimeout(() => client.close(), 5000);
    server.on('open', () => {
      clearTimeout(timer);
      for (const text of conn.pending) server.send(text);
      conn.pending = [];
    });
    server.on('message', (data) => void fromServer(conn, data));
    client.on('message', (data) => {
      conn.queue = conn.queue.then(() => fromClient(conn, data)).catch(() => undefined);
    });
    server.on('error', () => client.close());
    client.on('error', () => server.terminate());
    server.on('close', () => {
      client.close();
      end(conn);
    });
    client.on('close', () => {
      clearTimeout(timer);
      server.terminate();
      end(conn);
    });
  }

  async function fromClient(conn: Connection, data: RawData): Promise<void> {
    const text = data.toString();
    let reply: object | 'answered' | undefined;
    try {
      reply = await onCall(conn, JSON.parse(text) as Message);
    } catch {
      reply = undefined;
    }
    if (reply === 'answered') return;
    if (conn.server.readyState === WebSocket.CONNECTING) conn.pending.push(reply ? JSON.stringify(reply) : text);
    else if (conn.server.readyState === WebSocket.OPEN) conn.server.send(reply ? JSON.stringify(reply) : text);
  }

  /** Looks at one call of the test. Returns the call to send instead, or `answered` when the relay answered it. */
  async function onCall(conn: Connection, message: Message): Promise<object | 'answered' | undefined> {
    const { id, guid = '', method = '', params = {}, metadata } = message;
    const object = conn.objects.get(guid);
    const at = Date.now();
    const context = conn.contexts.get(guid);
    // The relay needs these events itself until the context closes.
    if (context && method === 'updateSubscription' && params.enabled === false && NETWORK.includes(params.event ?? '')) return answer(conn, id, {});
    if (context && method === 'setNetworkInterceptionPatterns') {
      // The client's list replaces the server's whole list, so the relay's own pattern goes into every list.
      context.patterns = params.patterns ?? [];
      if (context.ours) return { ...message, params: { patterns: [...context.patterns, context.ours] } };
    }
    if (context && method === 'close') {
      await lookAgain(conn, guid);
      closeRequests(conn, guid);
    }
    const routed = object?.type === 'Route' ? conn.requests.get(object.request ?? '') : undefined;
    if (routed && method === 'fulfill') routed.answeredBy = 'test';
    // The test's own routes had their turn and let the request through: Retest answers it with 500 instead.
    if (routed?.target && method === 'continue' && id !== undefined) {
      routed.answeredBy = 'retest';
      conn.calls.set(id, { fulfil: routed });
      return { ...message, method: 'fulfill', params: SERVER_ERROR };
    }
    if (metadata?.internal || conn.worker === undefined || id === undefined) return undefined;
    const location = metadata?.location && { location: metadata.location };
    const selector = params.selector ?? '';
    if (method === 'expect') conn.calls.set(id, { check: { at, guid, params, ...location } });
    // Playwright also resolves a locator internally by waiting for a strict attached handle.
    if (method === 'waitForSelector' && !(params.strict && params.state === 'attached' && !params.omitReturnValue)) {
      conn.calls.set(id, { wait: { at, selector, state: params.state ?? 'visible', ...location } });
    }
    if (READS.has(method)) seen.reads.push({ worker: conn.worker, at, kind: method, selector, ...location });
    if (!ACTIONS.has(method)) return undefined;
    const action: SeenAction = { worker: conn.worker, at, kind: method, selector, ...location };
    seen.actions.push(action);
    if (!plans.some((plan) => plan.kind === 'skipped-action')) return undefined;
    const test = await waitForTest(conn.worker, at);
    const plan = test && simulations.get(test.id);
    if (!test || plan?.kind !== 'skipped-action') return undefined;
    // The location names the call. Its selector may hold a value the test makes anew in each run.
    const { file, line, column } = metadata?.location ?? {};
    const same = method === plan.action && (plan.location ? file !== undefined && path.relative(cwd, file) === plan.location.file && line === plan.location.line && column === plan.location.column : selector === plan.selector);
    if (!same || count(`${test.id} action`) !== plan.occurrence) return undefined;
    action.skipped = true;
    seen.applied.set(test.id, at);
    // Playwright's client reads the chosen options from the answer to a `selectOption`.
    return answer(conn, id, method === 'selectOption' ? { values: [] } : {});
  }

  async function fromServer(conn: Connection, data: RawData): Promise<void> {
    const text = data.toString();
    try {
      const message = JSON.parse(text) as Message;
      // Only the answers to the relay's own calls stay here.
      if (typeof message.id === 'string' && message.id.startsWith(OWN_PREFIX)) {
        conn.own.get(message.id)?.(message);
        conn.own.delete(message.id);
        return;
      }
      await onServerMessage(conn, message);
    } catch {
      // A message the relay cannot read still goes to the test.
    }
    if (conn.client.readyState === WebSocket.OPEN) conn.client.send(text);
  }

  async function onServerMessage(conn: Connection, message: Message): Promise<void> {
    const { id, guid = '', method = '', params = {} } = message;
    const at = Date.now();
    const call = id === undefined ? undefined : conn.calls.get(id);
    if (id !== undefined) conn.calls.delete(id);
    if (call && 'check' in call) return onCheck(conn, call.check, message, at);
    if (call && 'wait' in call && conn.worker !== undefined) {
      const { state, ...wait } = call.wait;
      // A successful wait observed a condition. A timeout can also be synchronization or cleanup.
      if (message.error) {
        seen.reads.push({ ...wait, worker: conn.worker, kind: 'waitForSelector' });
      } else {
        seen.pageChecks.push({
          ...wait, worker: conn.worker, ended: at, expression: `waitForSelector:${state}`,
          negated: state === 'hidden' || state === 'detached', passed: true,
        });
      }
      return;
    }
    if (call && 'fulfil' in call && message.error === undefined && call.fulfil.target) {
      call.fulfil.target.answered = true;
      checkApplied(call.fulfil);
    }
    if (method === '__create__' && params.guid && params.type) {
      const init = params.initializer ?? {};
      conn.objects.set(params.guid, {
        type: params.type,
        parent: guid,
        url: init.url,
        method: init.method,
        navigation: init.isNavigationRequest,
        frame: init.frame?.guid,
        mainFrame: init.mainFrame?.guid,
        request: init.request?.guid,
        status: init.status,
      });
      if (params.type === 'BrowserContext') onContext(conn, params.guid);
    }
    const object = conn.objects.get(guid);
    const adopted = method === '__adopt__' ? conn.objects.get(params.guid ?? '') : undefined;
    if (adopted) adopted.parent = guid;
    if (object && method === 'navigated') object.url = params.url;
    if (object?.type === 'BrowserContext' && (method === 'close' || method === '__dispose__')) closeRequests(conn, guid);
    if (method === '__dispose__') conn.objects.delete(guid);
    if (NETWORK.includes(method)) onNetwork(conn, guid, method, params, at);
  }

  function onContext(conn: Connection, guid: string): void {
    const context: { patterns: unknown[]; ours?: unknown } = { patterns: [] };
    conn.contexts.set(guid, context);
    for (const event of NETWORK) void ask(conn, guid, 'updateSubscription', { event, enabled: true });
    // Several tests can share a context, so include every targeted write request.
    const urls = new Set(plans.flatMap((plan) => (plan.kind === 'failed-request' ? [urlSource(plan.url)] : [])));
    if (conn.worker === undefined || urls.size === 0) return;
    context.ours = { regexSource: `^(?:${[...urls].join('|')})(?:[?#].*)?$`, regexFlags: '' };
    void ask(conn, guid, 'setNetworkInterceptionPatterns', { patterns: [context.ours] });
  }

  function onNetwork(conn: Connection, context: string, method: string, params: Params, at: number): void {
    const guid = params.request?.guid ?? conn.objects.get(params.response?.guid ?? '')?.request;
    if (!guid || conn.worker === undefined) return;
    if (method === 'request') return startRequest(conn, conn.worker, guid, context, params.page?.guid, at);
    const request = conn.requests.get(guid);
    if (!request) return;
    const status = conn.objects.get(params.response?.guid ?? '')?.status;
    if (method === 'response' && status !== undefined) request.status = status;
    if (method === 'requestFinished' || method === 'requestFailed') {
      request.ended = at;
      conn.requests.delete(guid);
    }
    if (method === 'requestFailed') {
      request.failed = true;
      if (request.own) probe(conn.worker, at, request.url);
    }
    checkApplied(request);
  }

  function startRequest(conn: Connection, worker: number, guid: string, context: string, pageGuid: string | undefined, at: number): void {
    const object = conn.objects.get(guid);
    if (!object?.url || !object.method) return;
    const url = new URL(object.url);
    const page = conn.objects.get(pageGuid ?? object.parent);
    const pageUrl = conn.objects.get(page?.mainFrame ?? '')?.url ?? '';
    // A form can navigate the main frame to a different host. Only the initial page load has no source host.
    const source = URL.canParse(pageUrl) ? new URL(pageUrl).hostname : '';
    const own = source ? source === url.hostname : object.navigation === true && object.frame === page?.mainFrame && SAFE_METHODS.has(object.method);
    const request: Request = { worker, at, method: object.method, url: `${url.origin}${url.pathname}`, own, save: !SAFE_METHODS.has(object.method), answeredBy: 'app', context };
    if (object.navigation && object.frame && object.frame === page?.mainFrame) request.mainFrame = true;
    seen.requests.push(request);
    conn.requests.set(guid, request);
    const test = testAt(seen.tests, worker, at);
    const plan = test && simulations.get(test.id);
    if (!own || !test || plan?.kind !== 'failed-request' || plan.method !== request.method || !new RegExp(`^${urlSource(plan.url)}$`).test(request.url)) return;
    if (count(`${test.id} save`) === plan.occurrence) request.target = { test: test.id };
  }

  // Confirm the simulation only after the browser receives HTTP 500 and the request finishes.
  function checkApplied(request: Request): void {
    const { target } = request;
    if (!target?.answered || request.status !== 500 || request.ended === undefined || request.failed || seen.applied.has(target.test)) return;
    seen.applied.set(target.test, Date.now());
  }

  // A request cut off when its context closes gets no end event.
  function closeRequests(conn: Connection, context?: string): void {
    for (const [guid, request] of conn.requests) {
      if (context !== undefined && request.context !== context) continue;
      request.closed = true;
      conn.requests.delete(guid);
    }
  }

  async function onCheck(conn: Connection, call: { at: number; guid: string; params: Params; location?: SourceLocation }, answer: Message, ended: number): Promise<void> {
    if (conn.worker === undefined) return;
    const { params } = call;
    const check: SeenCheck = { worker: conn.worker, at: call.at, ended, expression: params.expression ?? '', selector: params.selector ?? '', negated: params.isNot === true, passed: answer.error === undefined };
    if (call.location) check.location = call.location;
    seen.pageChecks.push(check);
    const test = testAt(seen.tests, conn.worker, call.at);
    if (!check.passed || !test) return;
    const mine = (item: { worker: number; at: number }) => item.worker === conn.worker && item.at >= test.started;
    // A frame sits under its page, and the page under its context. When the test closes that context, its last passed check is looked at again.
    let context = conn.objects.get(call.guid)?.parent;
    while (context !== undefined && !conn.contexts.has(context)) context = conn.objects.get(context)?.parent;
    if (context === undefined) return;
    const saves = [...conn.requests.values()].filter((request) => mine(request) && request.own && request.save);
    conn.lastChecks.set(context, { check, frame: call.guid, params, saves });
  }

  // Run when the test closes a context, before the close goes on. The test's body never waits for this.
  async function lookAgain(conn: Connection, context: string): Promise<void> {
    const last = conn.lastChecks.get(context);
    conn.lastChecks.delete(context);
    const save = last?.saves[0];
    if (!last || !save) return;
    const open = () => last.saves.some((request) => request.ended === undefined && !request.closed);
    for (const until = Date.now() + 5000; open() && Date.now() < until; ) await sleep(25);
    // The page takes a moment to show the answer.
    await sleep(150);
    const again = await ask(conn, last.frame, 'expect', last.params, 1000);
    // Only a clear answer counts: the check held, or it failed as a check. A page that is gone gives neither.
    if (again.error === undefined || again.error.error?.name === 'ExpectError') {
      last.check.early = { save: save.method, holdsAfter: again.error === undefined };
    }
  }

  function probe(worker: number, at: number, address: string): void {
    const { hostname, port, protocol } = new URL(address);
    const number = Number(port || (protocol === 'https:' ? 443 : 80));
    const host = `${hostname}:${number}`;
    probes.push(
      refused(hostname.replace(/^\[|\]$/g, ''), number).then((yes) => {
        if (yes) seen.unreachable.push({ worker, at, host });
      }),
    );
  }

  function ask(conn: Connection, guid: string, method: string, params: object, timeout = 5000): Promise<Message> {
    const id = `${OWN_PREFIX}${++nextOwn}`;
    return new Promise((resolve) => {
      if (conn.server.readyState !== WebSocket.OPEN) return resolve({ error: {} });
      conn.own.set(id, resolve);
      conn.server.send(JSON.stringify({ id, guid, method, params, metadata: { internal: true, timeout } }));
    });
  }

  function answer(conn: Connection, id: number | string | undefined, result: object): 'answered' {
    if (conn.client.readyState === WebSocket.OPEN) conn.client.send(JSON.stringify({ id, result }));
    return 'answered';
  }

  function count(key: string): number {
    const value = (counts.get(key) ?? 0) + 1;
    counts.set(key, value);
    return value;
  }

  // The reporter's word that a test began can reach the relay a little after the test's first call.
  async function waitForTest(worker: number, at: number): Promise<TestEntry | undefined> {
    for (const until = Date.now() + 2000; ; ) {
      const test = testAt(seen.tests, worker, at);
      if ((test && (test.ended === undefined || at <= test.ended)) || Date.now() >= until) return test;
      await new Promise<void>((resolve) => {
        waiters.push(resolve);
        setTimeout(resolve, 100);
      });
    }
  }

  function end(conn: Connection): void {
    if (!connections.delete(conn)) return;
    closeRequests(conn);
    for (const resolve of conn.own.values()) resolve({ error: {} });
    conn.own.clear();
  }

  return {
    endpoint: `ws://127.0.0.1:${port}/${token}`,
    reporterEndpoint: `ws://127.0.0.1:${port}/${token}/reporter`,
    seen,
    async settled() {
      await Promise.all(probes);
    },
    async close() {
      for (const conn of connections) {
        conn.client.terminate();
        conn.server.terminate();
        end(conn);
      }
      for (const socket of sockets.clients) socket.terminate();
      http.closeAllConnections();
      await new Promise((resolve) => http.close(resolve));
    },
  };
}

/**
 * Whether the host refuses a TCP connection. Only a refusal says the app is down: a name only the browser can
 * resolve, a proxy or a slow network make the connection fail while the app is up.
 */
function refused(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port, timeout: 2000 });
    const done = (yes: boolean) => {
      socket.destroy();
      resolve(yes);
    };
    socket.once('connect', () => done(false));
    socket.once('timeout', () => done(false));
    socket.once('error', (error: NodeJS.ErrnoException) => done(error.code === 'ECONNREFUSED'));
  });
}

function parse<T>(data: RawData): T | undefined {
  try {
    return JSON.parse(data.toString()) as T;
  } catch {
    return undefined;
  }
}

function withoutKind<T extends { kind: string }>({ kind: _kind, ...rest }: T): Omit<T, 'kind'> {
  return rest;
}
