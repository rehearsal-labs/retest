import type { TestContext } from 'node:test'
import type { TaskApp, TaskAppOptions } from '../fixtures/task-app/server.ts'
import type { LayoutReading, ReadStyle } from '../../src/driver/playwright/layout.ts'
import type { ConformanceDifference, SuiteDifference } from '../integration/engine-expectations.ts'
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { CHOICES_PAGE, TOGGLE_PATH } from '../fixtures/task-app/choices-page.ts'
import { LOCATORS_PAGE, ROW_COUNT } from '../fixtures/task-app/locators-page.ts'
import { SAVE_BUTTON } from '../fixtures/task-app/page.ts'
import { MORE_PATH, SCROLL_PAGE } from '../fixtures/task-app/scroll-page.ts'
import { startTaskApp } from '../fixtures/task-app/server.ts'
import { SERVICE_WORKER, SERVICE_WORKER_PAGE } from '../fixtures/task-app/service-worker.ts'
import { REMEMBER_COOKIE, SESSION_COOKIE, TASK_APP_PASSWORD } from '../fixtures/task-app/sign-in.ts'
import { NEXT_TITLE_PAGE, REDIRECTING_PAGE, TITLES_PAGE } from '../fixtures/task-app/titles-page.ts'
import { documentFactsSchema, pageFactsOf } from '../../src/driver/playwright/document-facts.ts'
import { layoutReadingSchema, measureLayout } from '../../src/driver/playwright/layout.ts'
import { Listeners } from '../../src/driver/playwright/listeners.ts'
import { layoutFunction, textMatchHelper } from '../../src/driver/playwright/page-scripts.ts'
import { createAppDataFolder, createTemporaryProfile, discardAppDataFolder, profilePrefix } from '../../src/driver/playwright/profiles.ts'
import { writeRedactedLog } from '../../src/driver/playwright/redacted-log.ts'
import { folderOwner, sweepFoldersIn } from '../../src/driver/playwright/runtime-folders.ts'
import { wheelDelta, wheelUnits } from '../../src/driver/playwright/wheel-delta.ts'
import { readSelector } from '../../src/protocol/locator.ts'
import { parse, s } from '../../src/protocol/schema.ts'
import { RedactedStream, Redactor } from '../../src/runner/redactor.ts'
import { originAndPath } from '../../src/shared/page-url.ts'
import { matchesText } from '../../src/shared/text-match.ts'
import { conformanceCases } from '../conformance/cases.ts'
import { repositoryRoot } from '../integration/cli-harness.ts'
import { conformanceDifferences, suiteDifferences } from '../integration/engine-differences.ts'
import {
  assertCaseOutcome,
  conformanceExpectation,
  conformanceMessageProblems,
  conformanceProblems,
  declarationProblems,
  declaredHere,
  filledIn,
  narrowedRun,
  readProofs,
  unconsulted,
} from '../integration/engine-expectations.ts'
import { isRunning } from '../support/run-harness.ts'

describe('browser document facts', () => {
  test('page facts keep the origin and path of the address, and the title as the page has it', () => {
    assert.deepEqual(pageFactsOf({ href: 'https://user:pass@app.test/done?order=7#top', title: '  Order\u001b[2J placed ' }), {
      url: 'https://app.test/done',
      title: '  Order\u001b[2J placed ',
    })
    assert.deepEqual(pageFactsOf({ href: 'about:blank', title: '' }), { url: 'about:blank' })
    assert.deepEqual(pageFactsOf({ href: 'data:text/html,<p>secret</p>', title: '\u0000 \t' }), { url: 'data:', title: '\u0000 \t' })
  })

  test('a title longer than Retest records reaches the parent whole', () => {
    const title = `${'a'.repeat(305)} hunter2 `
    assert.deepEqual(pageFactsOf({ href: 'https://app.test/', title }), { url: 'https://app.test/', title })
    assert.equal(pageFactsOf({ href: 'https://app.test/', title: 'b'.repeat(5000) }).title, 'b'.repeat(5000))
  })

  test('an address that is not a URL is an error of Retest, not a fact', () => {
    assert.throws(() => pageFactsOf({ href: 'not a url', title: 'x' }), /not a URL/)
  })
})

describe('the layout page function', () => {
  type Rect = { left: number; top: number; right: number; bottom: number }
  type Sizes = { scrollWidth: number; clientWidth: number; scrollHeight: number; clientHeight: number }

  const defaults: ReadStyle = { display: 'block', visibility: 'visible', opacity: 1, position: 'static', overflowX: 'visible', overflowY: 'visible', textOverflow: 'clip', lineClamp: 'none' }

  class FakeText {
    readonly nodeType = 3
    readonly data: string

    constructor(data: string) {
      this.data = data
    }
  }

  class FakeDocument {
    documentElement: FakeElement | null = null
    body: FakeElement | null = null
    title = 'Layout'
  }

  class FakeElement {
    readonly nodeType = 1
    readonly localName: string
    readonly rect: Rect
    readonly style: ReadStyle
    readonly sizes: Sizes
    readonly document: FakeDocument
    parentElement: FakeElement | null = null
    readonly childNodes: (FakeElement | FakeText)[] = []

    constructor(document: FakeDocument, localName: string, rect: Rect, style: Partial<ReadStyle> = {}, sizes: Partial<Sizes> = {}) {
      this.document = document
      this.localName = localName
      this.rect = rect
      this.style = { ...defaults, ...style }
      const width = rect.right - rect.left
      const height = rect.bottom - rect.top
      this.sizes = { scrollWidth: width, clientWidth: width, scrollHeight: height, clientHeight: height, ...sizes }
    }

    get scrollWidth(): number {
      return this.sizes.scrollWidth
    }

    get clientWidth(): number {
      return this.sizes.clientWidth
    }

    get scrollHeight(): number {
      return this.sizes.scrollHeight
    }

    get clientHeight(): number {
      return this.sizes.clientHeight
    }

    append(...nodes: (FakeElement | FakeText)[]): this {
      for (const node of nodes) {
        if (node instanceof FakeElement) node.parentElement = this
        this.childNodes.push(node)
      }
      return this
    }

    getBoundingClientRect(): Rect {
      return { ...this.rect }
    }

    getRootNode(): FakeDocument {
      return this.document
    }

    getAttribute(): null {
      return null
    }

    contains(other: FakeElement): boolean {
      for (let current: FakeElement | null = other; current !== null; current = current.parentElement) if (current === this) return true
      return false
    }

    querySelectorAll(selector: string): FakeElement[] {
      assert.equal(selector, '*')
      return this.childNodes.flatMap((node) => (node instanceof FakeElement ? [node, ...node.querySelectorAll('*')] : []))
    }
  }

  class FakeInput extends FakeElement {}

  const rect = (left: number, top: number, right: number, bottom: number): Rect => ({ left, top, right, bottom })
  const found = (from: number) => ({ steps: [{ by: 'elements', from, count: 1, pick: null }] })

  type Page = { document: FakeDocument; html: FakeElement; body: FakeElement; element: (name: string, box: Rect, style?: Partial<ReadStyle>, sizes?: Partial<Sizes>) => FakeElement; input: (box: Rect) => FakeElement; read: (words: boolean, ...elements: FakeElement[]) => unknown }

  function page(viewport = { width: 390, height: 844 }): Page {
    const document = new FakeDocument()
    const html = new FakeElement(document, 'html', rect(0, 0, viewport.width, viewport.height), {}, { clientWidth: viewport.width })
    const body = new FakeElement(document, 'body', rect(0, 0, viewport.width, viewport.height))
    html.append(body)
    document.documentElement = html
    document.body = body
    const scope = {
      document,
      Node: { TEXT_NODE: 3, DOCUMENT_POSITION_FOLLOWING: 4 },
      Element: FakeElement,
      HTMLInputElement: FakeInput,
      HTMLSelectElement: class {},
      HTMLTextAreaElement: class {},
      ShadowRoot: class {},
      HTMLSlotElement: class {},
      getComputedStyle: (element: FakeElement) => ({ ...element.style, opacity: String(element.style.opacity), getPropertyValue: (name: string) => (name === '-webkit-line-clamp' ? element.style.lineClamp : '') }),
      innerWidth: viewport.width,
      innerHeight: viewport.height,
      location: { href: 'http://app.test/cart' },
    }
    const read = (words: boolean, ...elements: FakeElement[]): unknown => {
      const compiled: unknown = new Function(...Object.keys(scope), `return (${layoutFunction})`)(...Object.values(scope))
      assert.ok(typeof compiled === 'function')
      return Reflect.apply(compiled, undefined, [words, 200, elements.map((_, index) => found(index)), ...elements])
    }
    return {
      document,
      html,
      body,
      element: (name, box, style, sizes) => new FakeElement(document, name, box, style, sizes),
      input: (box) => new FakeInput(document, 'input', box),
      read,
    }
  }

  const answerSchema = s.object({ reading: layoutReadingSchema, page: documentFactsSchema })

  function readingOf(answer: unknown): LayoutReading {
    const parsed = parse(answerSchema, answer)
    assert.ok(parsed.ok, JSON.stringify(parsed))
    return parsed.value.reading
  }

  test('is one self-contained function declaration that reads no value from its own source', () => {
    const compiled: unknown = new Function(`return (${layoutFunction})`)()
    assert.equal(typeof compiled, 'function')
    assert.ok(layoutFunction.startsWith('function readLayout(words, limit, queries, ...elements)'))
    assert.doesNotMatch(layoutFunction, /\$\{/)
    assert.doesNotMatch(layoutFunction, /\b(eval|Function)\(|\.click\(\)|dispatchEvent|\.value\s*=[^=]/)
  })

  test('lists the element after every element around it up to the body, with what each rule reads, and the words inside it', () => {
    const { body, element, read } = page()
    const wrap = element('div', rect(0, 0, 100, 20), { overflowX: 'hidden', overflowY: 'hidden' })
    const title = element('span', rect(0, 0, 114, 20))
    title.append(new FakeText('Release checklist'))
    wrap.append(new FakeText('  '), title)
    body.append(wrap)
    const answer = read(true, wrap)
    const reading = readingOf(answer)
    assert.deepEqual(reading.targets, [{ count: 1, node: 1, inner: [2] }])
    assert.deepEqual(reading.nodes.map((node) => [node.parent, node.words, node.style.overflowX]), [[-1, false, 'visible'], [0, false, 'hidden'], [1, true, 'visible']])
    assert.equal(reading.nodes[2]?.style.opacity, 1, 'opacity is read as a number')
    assert.deepEqual(reading.page, { width: 390, height: 844, edge: 390, scrollWidth: 390, rootOverflowX: 'visible', bodyOverflowX: 'visible' })
    assert.deepEqual(Reflect.get(Object(answer), 'page'), { href: 'http://app.test/cart', title: 'Layout' })
    assert.equal(measureLayout(reading, true).targets[0]?.element?.cut, 14)
  })

  test('reads two elements once each, shares what is around them, and marks a field', () => {
    const { body, element, input, read } = page()
    const search = input(rect(0, 30, 300, 70))
    const clear = element('button', rect(260, 38, 290, 62))
    const form = element('form', rect(0, 0, 390, 100))
    form.append(search, clear)
    body.append(form)
    const reading = readingOf(read(false, search, clear))
    assert.deepEqual(reading.targets, [{ count: 1, node: 2, inner: [] }, { count: 1, node: 3, inner: [] }])
    assert.deepEqual(reading.nodes.map((node) => [node.parent, node.field]), [[-1, false], [0, false], [1, true], [1, false]])
    const look = measureLayout(reading, false)
    assert.equal(look.nesting, undefined)
    assert.deepEqual(look.targets.map((target) => target.element?.field), [true, false])
  })

  test('an element outside the body, or the body itself, is found and not measured', () => {
    const { html, body, read } = page()
    const reading = readingOf(read(false, body, html))
    assert.deepEqual(reading.targets, [{ count: 1, node: null, inner: [] }, { count: 1, node: null, inner: [] }])
    assert.deepEqual(reading.nodes, [])
  })

  test("reads the page's widths and overflow as the page has them", () => {
    const { html, body, read } = page()
    Object.assign(html.sizes, { clientWidth: 375, scrollWidth: 1024 })
    Object.assign(body.style, { overflowX: 'hidden' })
    const reading = readingOf(read(false))
    assert.deepEqual(reading.page, { width: 390, height: 844, edge: 375, scrollWidth: 1024, rootOverflowX: 'visible', bodyOverflowX: 'hidden' })
    assert.equal(measureLayout(reading, false).hidesSideways, true)
  })
})

describe('browser listeners', () => {
  function unexpected(error: unknown): never {
    throw new Error('no listener should fail here', { cause: error })
  }

  test('every listener hears each value, in the order they were added', () => {
    const heard: string[] = []
    const listeners = new Listeners<string>(unexpected)
    listeners.add((value) => heard.push(`a ${value}`))
    listeners.add((value) => heard.push(`b ${value}`))
    listeners.emit('one')
    assert.deepEqual(heard, ['a one', 'b one'])
  })

  test('a listener that throws neither stops the others nor reaches the caller', () => {
    const errors: unknown[] = []
    const heard: string[] = []
    const listeners = new Listeners<string>((error) => errors.push(error))
    const failure = new Error('listener bug')
    listeners.add(() => {
      throw failure
    })
    listeners.add((value) => heard.push(value))
    listeners.emit('one')
    assert.deepEqual(heard, ['one'])
    assert.deepEqual(errors, [failure])
  })

  test('a removed listener hears nothing, even when removed during an emit', () => {
    const heard: string[] = []
    const listeners = new Listeners<string>(unexpected)
    let removeSecond = () => {}
    listeners.add(() => removeSecond())
    removeSecond = listeners.add((value) => heard.push(value))
    listeners.emit('one')
    listeners.emit('two')
    assert.deepEqual(heard, [])
  })

  test('clear removes every listener, including those an emit in progress has not reached', () => {
    const heard: string[] = []
    const listeners = new Listeners<string>(unexpected)
    listeners.add((value) => {
      heard.push(`a ${value}`)
      listeners.clear()
    })
    listeners.add((value) => heard.push(`b ${value}`))
    listeners.emit('one')
    listeners.emit('two')
    assert.deepEqual(heard, ['a one'])
  })

  test('the same function added twice is two listeners, removed one at a time', () => {
    const heard: string[] = []
    const listen = (value: string) => heard.push(value)
    const listeners = new Listeners<string>(unexpected)
    const removeFirst = listeners.add(listen)
    listeners.add(listen)
    removeFirst()
    listeners.emit('one')
    assert.deepEqual(heard, ['one'])
  })
})

describe('browser page url', () => {
  const cases: [url: string, expected: string][] = [
    ['https://app.test/tasks?page=2#top', 'https://app.test/tasks'],
    ['http://127.0.0.1:4173/', 'http://127.0.0.1:4173/'],
    ['http://127.0.0.1:4173', 'http://127.0.0.1:4173/'],
    ['https://app.test:443/a/b/', 'https://app.test/a/b/'],
    ['https://user:secret@app.test/private', 'https://app.test/private'],
    ['https://app.test/reset;token=1?code=2', 'https://app.test/reset;token=1'],
    ['http://[::1]:8080/x', 'http://[::1]:8080/x'],
    ['file:///Users/someone/page.html?x=1', 'file:///Users/someone/page.html'],
    ['about:blank', 'about:blank'],
    ['about:blank#frag', 'about:blank'],
    ['chrome-error://chromewebdata/', 'chrome-error://chromewebdata/'],
    ['data:text/html,<p>secret</p>', 'data:'],
    ['blob:https://app.test/0f6c', 'blob:'],
    ['javascript:alert(1)', 'javascript:'],
  ]

  for (const [url, expected] of cases) {
    test(`${url} is recorded as ${expected}`, () => {
      assert.equal(originAndPath(new URL(url)), expected)
    })
  }
})

describe('browser profiles and runtime folders', () => {
  async function exitedPid(): Promise<number> {
    const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' })
    const { pid } = child
    assert.ok(pid !== undefined)
    await once(child, 'exit')
    assert.equal(isRunning(pid), false)
    return pid
  }

  function scratch(t: TestContext): string {
    const folder = mkdtempSync(join(tmpdir(), 'retest-stale-test-'))
    t.after(() => rmSync(folder, { recursive: true, force: true }))
    return folder
  }

  test('a profile is named after the process that owns it', () => {
    assert.equal(profilePrefix(4242), 'retest-profile-4242-')
  })

  test('the sweep keeps every profile folder made outside a launch folder, marked or not, its process gone or not', async (t) => {
    const folder = scratch(t)
    const dead = await exitedPid()
    const names = [`${profilePrefix(dead)}a1B2c3`, `${profilePrefix(process.pid)}d4E5f6`, `${profilePrefix(1)}j1K2l3`, 'retest-profile-Xy12Ab', `${profilePrefix(dead)}unmarked`]
    for (const name of names) mkdirSync(join(folder, name))
    const marked = realpathSync(join(folder, names[0] ?? ''))
    writeFileSync(join(marked, '.retest-profile-owner.json'), JSON.stringify({ version: 1, pid: dead, path: marked }))
    writeFileSync(join(marked, 'Preferences'), '{}')
    assert.deepEqual(await sweepFoldersIn(folder), [])
    assert.deepEqual(readdirSync(folder).sort(), [...names].sort())
    assert.equal(existsSync(join(marked, 'Preferences')), true)
  })

  test('a configured folder is kept even when it carries a valid stale temporary-profile record', async (t) => {
    const folder = scratch(t)
    const dead = await exitedPid()
    const profile = await createTemporaryProfile(folder, dead)
    writeFileSync(join(profile, 'user-file.txt'), 'mine')
    assert.deepEqual(await sweepFoldersIn(folder), [])
    assert.equal(existsSync(join(profile, 'user-file.txt')), true, 'another launch never uses an old marker to delete persistent data')
  })

  test("an app's data folder is made in a launch folder of this process, which the sweep keeps while it lives, and goes whole when discarded", async (t) => {
    const made = await createAppDataFolder()
    t.after(() => rmSync(made.launch.path, { recursive: true, force: true }))
    assert.equal(dirname(made.path), made.launch.path)
    assert.match(basename(made.path), new RegExp(`^${profilePrefix(process.pid)}`), 'named as a browser profile is, so its processes carry a name of its own')
    assert.match(basename(made.launch.path), new RegExp(`^retest-browser-${process.pid}-`))
    assert.equal(JSON.parse(readFileSync(join(made.launch.path, '.retest-browser-owner.json'), 'utf8')).pid, process.pid)
    writeFileSync(join(made.path, 'Cookies'), 'session')
    assert.deepEqual(await sweepFoldersIn(dirname(made.launch.path)), [])
    assert.equal(existsSync(join(made.path, 'Cookies')), true, 'a live run keeps its data folder')
    assert.deepEqual(await discardAppDataFolder(made), [])
    assert.equal(existsSync(made.launch.path), false)
  })

  test("a killed run's app data folder goes at the next sweep once its process is gone, with what the app saved in it", async (t) => {
    const parent = scratch(t)
    const dead = await exitedPid()
    const launch = join(parent, `retest-browser-${dead}-Ab12Cd`)
    mkdirSync(launch)
    writeFileSync(join(launch, '.retest-browser-owner.json'), JSON.stringify({ ...folderOwner(), pid: dead }))
    const data = await createTemporaryProfile(launch, dead)
    mkdirSync(join(data, 'Local Storage'))
    writeFileSync(join(data, 'Local Storage', 'leveldb'), 'signed in')
    assert.deepEqual(await sweepFoldersIn(parent), [])
    assert.equal(existsSync(launch), false)
  })
})

describe('browser redacted log', () => {
  function logFile() {
    const lines: string[] = []
    let closed = false
    return {
      lines,
      closed: () => closed,
      writeFile: async (text: string) => { lines.push(text) },
      close: async () => { closed = true },
    }
  }

  test('completion waits for the last write and the file close, including a final line without a newline', async () => {
    const stream = new PassThrough()
    const written = Promise.withResolvers<void>()
    const closing = Promise.withResolvers<void>()
    const file = logFile()
    const output = writeRedactedLog([stream], {
      writeFile: async (text) => { await written.promise; await file.writeFile(text) },
      close: async () => { await closing.promise; await file.close() },
    }, (text) => text.replaceAll('password', '{{secret}}'))
    let finished = false
    void output.closed.then(() => { finished = true })
    stream.end('a password')
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.equal(finished, false)
    written.resolve()
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.deepEqual(file.lines, ['a {{secret}}\n'])
    assert.equal(finished, false)
    closing.resolve()
    assert.deepEqual(await output.closed, [])
    assert.equal(file.closed(), true)
  })

  test('a secret split at the oversized line boundary exposes neither part, and loss is reported', async () => {
    const stream = new PassThrough()
    const file = logFile()
    const secret = 'split-sensitive-value'
    const output = writeRedactedLog([stream], file, (text) => text.replaceAll(secret, '{{password}}'))
    stream.write(`${'x'.repeat(64 * 1024 - 3)}spl`)
    stream.write('it-sensitive-value')
    stream.end(`\nsafe ${secret}\n`)
    const problems = await output.closed
    const logged = file.lines.join('')
    assert.equal(logged.includes('sensitive-value'), false)
    assert.equal(logged.includes('spl'), false)
    assert.ok(logged.includes('safe {{password}}'))
    assert.match(problems.join(' '), /1 oversized output lines/)
    assert.match(logged, /Retest dropped/)
  })

  test('a streaming redactor keeps a known secret spanning two lines out of the output', async () => {
    const stream = new PassThrough()
    const file = logFile()
    const redactor = new Redactor()
    redactor.learn('password', 'sensitive-prefix\nsensitive-suffix')
    const output = writeRedactedLog([stream], file, (text) => redactor.redact(text), () => new RedactedStream(redactor))
    stream.write('typed sensitive-prefix\n')
    stream.end('sensitive-suffix\n')
    assert.deepEqual(await output.closed, [])
    assert.equal(file.lines.join(''), 'typed {{password}}\n')
  })

  test('discarding an oversized line also discards a multiline secret prefix held before that line', async () => {
    const stream = new PassThrough()
    const file = logFile()
    const redactor = new Redactor()
    redactor.learn('password', 'sensitive-prefix\nsensitive-suffix')
    const output = writeRedactedLog([stream], file, (text) => redactor.redact(text), () => new RedactedStream(redactor))
    stream.write('typed sensitive-prefix\n')
    stream.end(`${'x'.repeat(70 * 1024)}\nafter\n`)
    assert.match((await output.closed).join(' '), /oversized/)
    const logged = file.lines.join('')
    assert.equal(logged.includes('sensitive-prefix'), false)
    assert.ok(logged.includes('after\n'))
  })

  test('slow writes bound pending output by bytes and lines and make the loss explicit', async () => {
    const stream = new PassThrough()
    const first = Promise.withResolvers<void>()
    const file = logFile()
    const output = writeRedactedLog([stream], {
      writeFile: async (text) => { await first.promise; await file.writeFile(text) },
      close: file.close,
    }, (text) => text)
    for (let line = 0; line < 4000; line += 1) stream.write(`${'x'.repeat(1000)}\n`)
    stream.end()
    await new Promise<void>((resolve) => setImmediate(resolve))
    first.resolve()
    const problems = await output.closed
    assert.ok(file.lines.length <= 1025, 'at most the queued lines and one loss marker are written')
    assert.ok(Buffer.byteLength(file.lines.join('')) < 1024 * 1024 + 1024)
    assert.match(problems.join(' '), /pending log limit/)
    assert.match(file.lines.at(-1) ?? '', /Retest dropped/)
  })

  test('cancel drops unissued writes but waits for the issued write and file close', async () => {
    const stream = new PassThrough()
    const first = Promise.withResolvers<void>()
    const issued = Promise.withResolvers<void>()
    const file = logFile()
    const output = writeRedactedLog([stream], {
      writeFile: async (text) => { issued.resolve(); await first.promise; await file.writeFile(text) },
      close: file.close,
    }, (text) => text)
    stream.write('first\nsecond\nthird\n')
    await issued.promise
    output.cancel()
    first.resolve()
    assert.match((await output.closed).join(' '), /2 output lines/)
    assert.deepEqual(file.lines.slice(0, -1), ['first\n'])
    assert.equal(file.closed(), true)
  })

  test('write and close failures are reported without leaving completion pending', async () => {
    const stream = new PassThrough()
    const output = writeRedactedLog([stream], {
      writeFile: async () => { throw new Error('disk full') },
      close: async () => { throw new Error('close failed') },
    }, (text) => text)
    stream.end('one\n')
    assert.deepEqual(await output.closed, ["Could not write the browser's redacted output: disk full", 'Could not close the browser log: close failed'])
  })
})

describe('browser text match', () => {
  const cases: [string, string, boolean, boolean][] = [
    ['Save', 'Save', true, true],
    ['Save', 'save', true, false],
    ['Save draft', 'Save', true, false],
    ['  Save \n\t draft  ', 'Save draft', true, true],
    ['Save draft', '  Save   draft ', true, true],
    ['Save\u00a0draft', 'Save draft', true, true],
    ['Save draft', 'save', false, true],
    ['Save draft', 'DRAFT', false, true],
    ['Save  draft', 'e d', false, true],
    ['Save draft', 'Save  draft', false, true],
    ['Save', 'Save draft', false, false],
    ['', '', true, true],
    ['   ', '', true, true],
    ['anything', '', false, true],
    ['anything', '', true, false],
    ['Straße', 'STRASSE', false, false],
    ['Émile', 'émile', false, true],
  ]

  function pageMatches(text: string, wanted: string, exact: boolean): unknown {
    const make: unknown = new Function(`${textMatchHelper}\nreturn textMatcher`)()
    assert.ok(typeof make === 'function')
    const matches: unknown = Reflect.apply(make, undefined, [wanted, exact])
    assert.ok(typeof matches === 'function')
    return Reflect.apply(matches, undefined, [text])
  }

  test('text matches with the ends trimmed and whitespace collapsed: whole unless exact is false, in the same case unless ignoreCase', () => {
    for (const [text, wanted, exact, expected] of cases) {
      assert.equal(matchesText(text, wanted, { exact, ignoreCase: !exact }), expected, JSON.stringify({ text, wanted, exact }))
    }
    assert.ok(matchesText('Save draft', ' save  DRAFT', { exact: true, ignoreCase: true }))
    assert.ok(!matchesText('Save draft', 'save', { exact: true, ignoreCase: true }))
    assert.ok(matchesText('Save draft', 'e d', { exact: false, ignoreCase: false }))
    assert.ok(!matchesText('Save draft', 'save', { exact: false, ignoreCase: false }))
  })

  test('the page applies the same rule to text as Retest applies to accessible names', () => {
    for (const [text, wanted, exact, expected] of cases) {
      assert.equal(pageMatches(text, wanted, exact), expected, JSON.stringify({ text, wanted, exact }))
    }
  })

  const patterns: [string, string, string, boolean][] = [
    ['  Save\n draft ', '^Save draft$', '', true],
    ['Save draft', '^save', '', false],
    ['Save draft', '^save', 'i', true],
    ['Saved 12 tasks', '\\d+ tasks', '', true],
    ['Saved', 'Saved', 'g', true],
    ['Émile', 'émile', 'iu', true],
    ['abc', 'b', 'y', false],
  ]

  test('a pattern matches the same in Retest and in the page, and a g or y flag carries no position from one text to the next', () => {
    const make: unknown = new Function(`${textMatchHelper}\nreturn textMatcher`)()
    assert.ok(typeof make === 'function')
    for (const [text, pattern, flags, expected] of patterns) {
      const wanted = { pattern, flags }
      assert.equal(matchesText(text, wanted, { exact: true, ignoreCase: false }), expected, JSON.stringify({ text, pattern, flags }))
      const matches: unknown = Reflect.apply(make, undefined, [wanted, true])
      assert.ok(typeof matches === 'function')
      assert.equal(Reflect.apply(matches, undefined, [text]), expected, `page: ${JSON.stringify({ text, pattern, flags })}`)
      assert.equal(Reflect.apply(matches, undefined, [text]), expected, `page, again: ${JSON.stringify({ text, pattern, flags })}`)
    }
  })
})

describe('browser wheel delta', () => {
  test('Chrome reads a wheel delta in CSS pixels from build 158.0.8111.0 on, and in the viewport’s pixels up to 158.0.8110.0', () => {
    assert.equal(wheelUnits({ product: 'Chrome', version: '158.0.8110.0' }), 'viewport')
    assert.equal(wheelUnits({ product: 'Chrome', version: '158.0.8110.99' }), 'viewport')
    assert.equal(wheelUnits({ product: 'Chrome', version: '158.0.8111.0' }), 'css')
    assert.equal(wheelUnits({ product: 'Chrome', version: '158.0.8111.1' }), 'css')
  })

  test('the Chrome releases measured read the delta as the rule says', () => {
    assert.equal(wheelUnits({ product: 'Chrome', version: '158.0.8127.36' }), 'css')
    assert.equal(wheelUnits({ product: 'Chrome', version: '157.0.8103.79' }), 'viewport')
    assert.equal(wheelUnits({ product: 'Chrome', version: '156.0.8078.80' }), 'viewport')
    assert.equal(wheelUnits({ product: 'Chrome', version: '156.0.8078.79' }), 'viewport')
    assert.equal(wheelUnits({ product: 'Chrome', version: '153.0.8010.12' }), 'viewport')
    assert.equal(wheelUnits({ product: 'Chrome', version: '159.0.8129.0' }), 'css')
    assert.equal(wheelUnits({ product: 'Chrome', version: '1000.0.0.0' }), 'css')
  })

  test('the headless shell follows its build as Chrome does', () => {
    assert.equal(wheelUnits({ product: 'HeadlessChrome', version: '153.0.8010.12' }), 'viewport')
    assert.equal(wheelUnits({ product: 'HeadlessChrome', version: '157.0.8103.78' }), 'viewport')
    assert.equal(wheelUnits({ product: 'HeadlessChrome', version: '158.0.8110.0' }), 'viewport')
    assert.equal(wheelUnits({ product: 'HeadlessChrome', version: '158.0.8111.0' }), 'css')
  })

  test('an Electron app follows the Chromium it embeds, which its handshake names as Chrome', () => {
    assert.equal(wheelUnits({ product: 'Chrome', version: '152.0.7977.130' }), 'viewport')
  })

  test('a browser that numbers its own builds, such as Microsoft Edge, is read by its major version alone', () => {
    assert.equal(wheelUnits({ product: 'Edg', version: '156.0.4314.58' }), 'viewport')
    assert.equal(wheelUnits({ product: 'Edg', version: '157.0.4400.0' }), 'viewport')
    assert.equal(wheelUnits({ product: 'Edg', version: '158.0.4400.0' }), 'css')
    assert.equal(wheelUnits({ product: 'Edg', version: '159.0.4500.0' }), 'css')
  })

  test('a version that cannot be read is taken to read the delta in CSS pixels, as the protocol says', () => {
    for (const version of ['unknown', '158', '158.0.8111', '158.0.8111.0.1', '158.0.x.0', '']) {
      assert.equal(wheelUnits({ product: 'Chrome', version }), 'css', version)
    }
  })

  test('the delta sent is the CSS pixels times the page scale in the viewport’s pixels, and the CSS pixels themselves otherwise', () => {
    assert.deepEqual(wheelDelta({ x: 0, y: 60 }, 0.42, 'viewport'), { x: 0, y: 60 * 0.42 })
    assert.deepEqual(wheelDelta({ x: -30, y: 60 }, 2, 'viewport'), { x: -60, y: 120 })
    assert.deepEqual(wheelDelta({ x: -30, y: 60 }, 0.42, 'css'), { x: -30, y: 60 })
    assert.deepEqual(wheelDelta({ x: 0, y: 60 }, 1, 'viewport'), { x: 0, y: 60 })
  })
})

describe('locator selector fuzz', () => {
  const seed = 20261201
  const strings = 6000

  type ParseSelector = (selector: string) => unknown

  function playwrightParseSelector(): ParseSelector {
    const required: unknown = createRequire(import.meta.url)('playwright-core/lib/coreBundle')
    const helpers = typeof required === 'object' && required !== null && 'iso' in required ? required.iso : undefined
    const found = typeof helpers === 'object' && helpers !== null && 'parseSelector' in helpers ? helpers.parseSelector : undefined
    if (typeof found !== 'function') throw new Error("Playwright's bundle has no parseSelector among its isomorphic helpers")
    return (selector) => Reflect.apply(found, undefined, [selector])
  }

  const parseSelector = playwrightParseSelector()

  const cssNames: ReadonlySet<string> = new Set(['not', 'is', 'where', 'has', 'scope'])
  const ownNames = ['light', 'visible', 'text', 'text-matches', 'text-is', 'has-text', 'above', 'below', 'right-of', 'left-of', 'near', 'nth-match']
  const otherNames = ['not', 'is', 'where', 'has', 'scope', 'hover', 'nth-child', 'first-child', 'checked']

  const fragments = [
    'li', 'p', '.a', '#b', '*', 'ul', '[x="y"]', '[title=":has-text(x)"]', "[t='/*']", ' ', '  ', '\t', '\n', '\r\n', '\f',
    '>', '+', '~', ',', '(', ')', '[', ']', '"', "'", '`', '"Saved"', "'Saved'", ':', '::', '/*', '*/', '/**/', '/*"*/',
    "/*'*/", '/* >> */', '\\', '\\-', '\\74 ', '\\54', '\\3a ', '\\:', '\\"', '\\/', '\\>', '>>', ' >> ', '=', '_react=',
    'text=', 'xpath=', 'css=', 'css:light=', '*retest-look=', '//', '..', '(//', 'é', '😀', '\u00a0', '\u200b', '\u2028', 'x',
    '-', '--', '1', '2n+1', '\\31 ', '\\0', '\\\n', 'url(', '@x', '{', '}', ';', '%', '|', '|=', '^=',
  ]

  function random(start: number): () => number {
    let state = start >>> 0
    return () => {
      state = (state + 0x6d2b79f5) >>> 0
      let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
      mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
      return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296
    }
  }

  const next = random(seed)
  function pick<T>(list: readonly T[]): T {
    const item = list[Math.floor(next() * list.length)]
    if (item === undefined) throw new Error('pick() takes a list with items')
    return item
  }

  function spelled(name: string): string {
    return [...name]
      .map((character) => {
        const roll = next()
        if (roll < 0.12) return `\\${character}`
        if (roll < 0.24) return `\\${character.codePointAt(0)?.toString(16) ?? ''}${next() < 0.5 ? ' ' : ''}`
        if (roll < 0.32) return character.toUpperCase()
        return character
      })
      .join('')
  }

  function pseudoClass(): string {
    const name = spelled(pick(next() < 0.7 ? ownNames : otherNames))
    const comment = next() < 0.2 ? pick(['/**/', '/*"*/', '/* x */']) : ''
    const argument = next() < 0.6 ? `(${pick(['"Saved"', "'x'", '#name', 'li', '2', 'li, 2', ''])})` : ''
    return `:${comment}${name}${argument}`
  }

  function generated(): string {
    const count = 1 + Math.floor(next() * 7)
    let text = ''
    for (let index = 0; index < count; index++) text += next() < 0.4 ? pseudoClass() : pick(fragments)
    return text
  }

  function functionNames(value: unknown, into: Set<string>): Set<string> {
    if (Array.isArray(value)) {
      for (const item of value) functionNames(item, into)
      return into
    }
    if (typeof value !== 'object' || value === null) return into
    if ('name' in value && typeof value.name === 'string' && 'args' in value && Array.isArray(value.args)) into.add(value.name)
    for (const item of Object.values(value)) functionNames(item, into)
    return into
  }

  type Reading = { readonly kind: string; readonly names: readonly string[] } | { readonly parts: number } | 'unparsed'

  function playwrightReading(selector: string): Reading {
    let parsed: unknown
    try {
      parsed = parseSelector(selector)
    } catch {
      return 'unparsed'
    }
    const parts = typeof parsed === 'object' && parsed !== null && 'parts' in parsed && Array.isArray(parsed.parts) ? parsed.parts : []
    if (parts.length !== 1) return { parts: parts.length }
    const [part] = parts
    const kind = typeof part === 'object' && part !== null && 'name' in part && typeof part.name === 'string' ? part.name : ''
    const body = typeof part === 'object' && part !== null && 'body' in part ? part.body : undefined
    return { kind, names: kind === 'css' ? [...functionNames(body, new Set())] : [] }
  }

  test(`every selector Retest takes is one plain CSS part or one XPath part to Playwright 1.65.1 (${strings} strings, seed ${seed})`, (t) => {
    const holes: string[] = []
    let taken = 0
    let refused = 0
    let unparsed = 0
    for (let index = 0; index < strings; index++) {
      const selector = generated()
      const read = readSelector(selector)
      if ('problem' in read) {
        refused++
        continue
      }
      taken++
      const reading = playwrightReading(selector)
      if (reading === 'unparsed') {
        unparsed++
        continue
      }
      if ('parts' in reading) {
        holes.push(`${JSON.stringify(selector)}: Retest read one ${read.by} part, Playwright ${reading.parts}`)
        continue
      }
      if (reading.kind !== read.by) holes.push(`${JSON.stringify(selector)}: Retest read ${read.by}, Playwright ${reading.kind}`)
      const own = reading.names.filter((name) => !cssNames.has(name))
      if (own.length > 0) holes.push(`${JSON.stringify(selector)}: Playwright reads :${own.join(', :')}`)
    }
    t.diagnostic(`${strings} strings: Retest took ${taken} (${unparsed} of them Playwright cannot parse) and refused ${refused}`)
    assert.deepEqual(holes, [])
    assert.ok(taken > strings / 10, `the generator gave Retest too few strings to take: ${taken}`)
    assert.ok(refused > strings / 10, `the generator gave Retest too few strings to refuse: ${refused}`)
  })

  test("the review's five spellings are among what Playwright reads as its own, and Retest refuses each", () => {
    for (const selector of ['li:has\\-text("Saved")', 'li:\\74 ext("Saved")', 'li:has-tex\\74 ("Saved")', 'li:/**/has-text("Saved")', '/*"*/li:has-text("Saved")/*"*/']) {
      const reading = playwrightReading(selector)
      assert.ok(reading !== 'unparsed' && 'names' in reading && reading.names.some((name) => name === 'has-text' || name === 'text'), selector)
      assert.ok('problem' in readSelector(selector), selector)
    }
  })
})

describe('cdp task app fixture', () => {
  const CLI = fileURLToPath(new URL('../fixtures/task-app/cli.ts', import.meta.url))

  async function start(t: TestContext, options?: TaskAppOptions): Promise<TaskApp> {
    const app = await startTaskApp(options)
    t.after(() => app.close())
    return app
  }

  async function page(app: TaskApp): Promise<string> {
    const response = await fetch(`${app.url}/`)
    assert.equal(response.status, 200)
    return response.text()
  }

  function save(app: TaskApp, body: string): Promise<Response> {
    return fetch(`${app.url}/api/tasks`, { method: 'POST', headers: { 'content-type': 'application/json' }, body })
  }

  async function savedTitle(app: TaskApp, title: string): Promise<unknown> {
    const response = await save(app, JSON.stringify({ title }))
    assert.equal(response.status, 200)
    return response.json()
  }

  async function until(condition: () => boolean | Promise<boolean>, timeoutMs = 2000): Promise<void> {
    const deadline = performance.now() + timeoutMs
    while (!(await condition())) {
      if (performance.now() > deadline) assert.fail(`condition not met within ${timeoutMs} ms`)
      await delay(5)
    }
  }

  async function html(app: TaskApp, path: string, headers: Record<string, string> = {}): Promise<string> {
    const response = await fetch(`${app.url}${path}`, { headers })
    assert.equal(response.status, 200, path)
    assert.equal(response.headers.get('content-type'), 'text/html; charset=utf-8', path)
    assert.equal(response.headers.get('cache-control'), 'no-store', path)
    return response.text()
  }

  function signIn(app: TaskApp, body: unknown): Promise<Response> {
    return fetch(`${app.url}/api/sign-in`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  }

  type DevicePage = { shown: ReadonlyMap<string, string>; click(pointerType: string): void }

  function runDeviceScript(text: string, navigator: Record<string, unknown>): DevicePage {
    const script = /<script>([\s\S]*)<\/script>/.exec(text)?.[1]
    assert.ok(script !== undefined, 'the device page has its script')
    const shown = new Map<string, string>()
    const listeners = new Map<string, (event: { pointerType: string }) => void>()
    const element = (testId: string) => ({
      set textContent(value: string) {
        shown.set(testId, value)
      },
      addEventListener: (type: string, listener: (event: { pointerType: string }) => void) => void listeners.set(type, listener),
    })
    const document = { querySelector: (selector: string) => element(/data-testid="([^"]+)"/.exec(selector)?.[1] ?? selector) }
    const window: Record<string, unknown> = { innerWidth: 1280, innerHeight: 600, devicePixelRatio: 1, navigator, document }
    window['window'] = window
    runInNewContext(script, window)
    return { shown, click: (pointerType) => listeners.get('click')?.({ pointerType }) }
  }

  test('serves one page with the three controls, no external resources and no caching', async (t) => {
    const app = await start(t)
    assert.match(app.url, /^http:\/\/127\.0\.0\.1:\d+$/)
    const response = await fetch(`${app.url}/`)
    assert.equal(response.headers.get('content-type'), 'text/html; charset=utf-8')
    assert.equal(response.headers.get('cache-control'), 'no-store')
    const markup = await response.text()
    assert.match(markup, /<input id="task-title" data-testid="task-title" autocomplete="off">/)
    assert.equal(markup.split(SAVE_BUTTON).length - 1, 1)
    assert.match(markup, /<p data-testid="saved-task"><\/p>/)
    assert.match(markup, /'Saving…'/)
    assert.doesNotMatch(markup, /https?:\/\//)
  })

  test('saves a task and counts one submission per save', async (t) => {
    const app = await start(t)
    assert.deepEqual(await savedTitle(app, 'Release checklist'), { title: 'Release checklist' })
    assert.equal(app.submissions(), 1)
    const count = await fetch(`${app.url}/api/submissions`)
    assert.deepEqual(await count.json(), { count: 1 })
  })

  test('broken mode saves the title without its last character', async (t) => {
    const app = await start(t, { mode: 'broken' })
    assert.deepEqual(await savedTitle(app, 'Release checklist'), { title: 'Release checklis' })
    assert.deepEqual(await savedTitle(app, 'Launch 🚀'), { title: 'Launch ' })
    assert.deepEqual(await savedTitle(app, ''), { title: '' })
    assert.equal(app.submissions(), 3)
  })

  test('delayed mode counts a save at once and answers it after the delay', async (t) => {
    const app = await start(t, { mode: 'delayed', delayMs: 200 })
    const started = performance.now()
    let answered = false
    const reply = save(app, JSON.stringify({ title: 'Later' })).then((response) => {
      answered = true
      return response.json()
    })
    await until(() => app.submissions() === 1)
    assert.equal(answered, false)
    assert.deepEqual(await reply, { title: 'Later' })
    assert.ok(performance.now() - started >= 195)
  })

  test('delayed mode waits 1500 ms unless told otherwise', async (t) => {
    const app = await start(t, { mode: 'delayed' })
    const started = performance.now()
    assert.deepEqual(await savedTitle(app, 'Later'), { title: 'Later' })
    assert.ok(performance.now() - started >= 1495)
  })

  test('each page mode adds its own change and keeps one save button unless it duplicates it', async (t) => {
    const pages = new Map<string, string>()
    for (const mode of ['duplicate', 'overlay', 'disabled', 'readonly', 'replaced', 'covered-on-press', 'covered-on-hover'] as const) {
      pages.set(mode, await page(await start(t, { mode })))
    }
    const count = (markup: string | undefined, part: string) => (markup ?? '').split(part).length - 1

    assert.equal(count(pages.get('duplicate'), SAVE_BUTTON), 2)
    assert.match(pages.get('overlay') ?? '', /<\/main>\n<div style="position: fixed; inset: 0"><\/div>/)
    assert.match(pages.get('disabled') ?? '', /data-testid="task-title" autocomplete="off" disabled value="Existing task">/)
    assert.match(pages.get('readonly') ?? '', /data-testid="task-title" autocomplete="off" readonly value="Existing task">/)
    assert.match(pages.get('replaced') ?? '', /replaceWith\(next\)[\s\S]*}, 300\)\)/)
    assert.match(pages.get('covered-on-press') ?? '', /addEventListener\('pointerdown', \(\) => \{\n  const cover/)
    assert.match(pages.get('covered-on-hover') ?? '', /addEventListener\('pointerover'[\s\S]*addEventListener\('click', [\s\S]*save\(\)\n}, true\)/)
    for (const [mode, markup] of pages) {
      if (mode !== 'duplicate') assert.equal(count(markup, SAVE_BUTTON), 1, mode)
    }
  })

  test('the hang route starts a page and never finishes it', async (t) => {
    const app = await startTaskApp()
    const response = await fetch(`${app.url}/hang`)
    assert.equal(response.status, 200)
    assert.ok(response.body)
    const reader = response.body.getReader()
    const first = await reader.read()
    assert.equal(first.done, false)
    const rest = reader.read().then(
      () => 'finished',
      () => 'cut off',
    )
    assert.equal(await Promise.race([rest, delay(200, 'still open')]), 'still open')

    await app.close()
    assert.equal(await rest, 'cut off')
    t.diagnostic('close() returned with a hanging response open')
  })

  test('refuses a save without a string title and does not count it', async (t) => {
    const app = await start(t)
    for (const body of ['not json', '[]', '{"title":5}', '{}']) {
      const response = await save(app, body)
      assert.equal(response.status, 400, body)
      await response.body?.cancel()
    }
    assert.equal(app.submissions(), 0)
  })

  test('answers routes it does not know with 404', async (t) => {
    const app = await start(t)
    const routes: [method: string, path: string][] = [['GET', '/nowhere'], ['GET', '/api/tasks'], ['POST', '/']]
    for (const [method, path] of routes) {
      const response = await fetch(`${app.url}${path}`, { method })
      assert.equal(response.status, 404, `${method} ${path}`)
      await response.body?.cancel()
    }
  })

  test('refuses a delay the mode does not use or that is not a whole number of milliseconds', async () => {
    await assert.rejects(startTaskApp({ mode: 'ok', delayMs: 10 }), TypeError)
    await assert.rejects(startTaskApp({ mode: 'delayed', delayMs: -1 }), RangeError)
    await assert.rejects(startTaskApp({ mode: 'delayed', delayMs: 1.5 }), RangeError)
  })

  test('closing drops a pending delayed reply at once and is safe to repeat', async () => {
    const app = await startTaskApp({ mode: 'delayed', delayMs: 60_000 })
    const reply = save(app, JSON.stringify({ title: 'Never' })).then(
      () => 'answered',
      () => 'cut off',
    )
    await until(() => app.submissions() === 1)
    const started = performance.now()
    await Promise.all([app.close(), app.close()])
    await app.close()
    assert.ok(performance.now() - started < 1000)
    assert.equal(await reply, 'cut off')
    await assert.rejects(fetch(`${app.url}/`))
  })

  test('each app counts its own submissions', async (t) => {
    const first = await start(t)
    const second = await start(t)
    await savedTitle(first, 'One')
    assert.deepEqual([first.submissions(), second.submissions()], [1, 0])
  })

  test('the command line prints the URL of a running app', async (t) => {
    const child = spawn(process.execPath, [CLI, '--mode', 'broken'], { stdio: ['ignore', 'pipe', 'pipe'] })
    t.after(() => child.kill())
    const [line] = await once(child.stdout, 'data')
    const url = String(line).trim()
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/)
    const response = await fetch(`${url}/api/tasks`, { method: 'POST', body: JSON.stringify({ title: 'Ship' }) })
    assert.deepEqual(await response.json(), { title: 'Shi' })
    t.diagnostic(`fixture command pid ${child.pid}`)
  })

  test('the command line refuses an unknown mode or delay with status 2', async () => {
    for (const args of [['--mode', 'sideways'], ['--mode', 'delayed', '--delay-ms', 'soon'], ['--colour']]) {
      const child = spawn(process.execPath, [CLI, ...args], { stdio: ['ignore', 'pipe', 'pipe'] })
      let stderr = ''
      child.stderr.on('data', (chunk: Buffer) => (stderr += String(chunk)))
      const [code] = await once(child, 'exit')
      assert.equal(code, 2, args.join(' '))
      assert.match(stderr, /Usage: node tests\/fixtures\/task-app\/cli\.ts/)
    }
  })

  test('serves the locator conformance page with its rows and nothing from outside', async (t) => {
    const app = await start(t)
    const markup = await html(app, '/locators')
    assert.equal(markup, LOCATORS_PAGE)
    assert.equal(markup.split('<li>Row</li>').length - 1, ROW_COUNT)
    assert.doesNotMatch(markup, /https?:\/\//)
  })

  test('the device page shows the user agent and client hints the request carried, as text', async (t) => {
    const app = await start(t)
    const markup = await html(app, '/device', { 'user-agent': 'Agent <b>"one"</b>', 'sec-ch-ua': '"Brand";v="1"' })
    assert.match(markup, /<span data-testid="user-agent-header">Agent &lt;b&gt;&quot;one&quot;&lt;\/b&gt;<\/span>/)
    assert.match(markup, /<span data-testid="client-hints-header">&quot;Brand&quot;;v=&quot;1&quot;<\/span>/)
    assert.match(markup, /<meta name="viewport" content="width=device-width, initial-scale=1">/)
    assert.match(await html(app, '/device'), /<span data-testid="client-hints-header"><\/span>/)
  })

  test('the device page reads client hints only where the browser has them, and its button hears a click either way', async (t) => {
    const app = await start(t)
    const markup = await html(app, '/device')
    const firefox = runDeviceScript(markup, { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:133.0) Gecko/20100101 Firefox/133.0' })
    firefox.click('mouse')
    assert.deepEqual([firefox.shown.get('width'), firefox.shown.get('touch'), firefox.shown.get('client-hints'), firefox.shown.get('touch-events')], ['1280', 'false', '', 'click:mouse'])
    const chrome = runDeviceScript(markup, { userAgent: 'Mozilla/5.0 Chrome/154.0.0.0', userAgentData: { brands: [{ brand: 'Chromium' }, { brand: 'Google Chrome' }] } })
    chrome.click('mouse')
    assert.deepEqual([chrome.shown.get('client-hints'), chrome.shown.get('touch-events')], ['Chromium, Google Chrome', 'click:mouse'])
  })

  test('signing in with the password sets a session cookie and a cookie that remembers the user for a day', async (t) => {
    const app = await start(t)
    assert.match(await html(app, '/login'), /<input id="password" data-testid="password" type="password"/)
    const response = await signIn(app, { user: 'alice', password: TASK_APP_PASSWORD })
    assert.equal(response.status, 200)
    const [session, remember] = response.headers.getSetCookie()
    assert.match(session ?? '', new RegExp(`^${SESSION_COOKIE}=[0-9a-f-]{36}; Path=/; HttpOnly; SameSite=Lax$`))
    assert.equal(remember, `${REMEMBER_COOKIE}=alice; Path=/; Max-Age=86400; SameSite=Strict`)
    const cookie = (session ?? '').split(';')[0] ?? ''
    assert.match(await html(app, '/account', { cookie: `other=1; ${cookie}` }), /<p data-testid="account">Signed in as alice<\/p>/)
  })

  test('a wrong password, a missing user or a body that is not a sign-in starts no session', async (t) => {
    const app = await start(t)
    for (const body of [{ user: 'alice', password: 'wrong' }, { user: '', password: TASK_APP_PASSWORD }, { password: TASK_APP_PASSWORD }, 'alice', null]) {
      const response = await signIn(app, body)
      assert.equal(response.status, 401, JSON.stringify(body))
      assert.deepEqual(response.headers.getSetCookie(), [])
      await response.body?.cancel()
    }
  })

  test('the account page shows a request without a known session as signed out, and escapes the user name', async (t) => {
    const app = await start(t)
    assert.match(await html(app, '/account'), /<p data-testid="account">Signed out<\/p>/)
    assert.match(await html(app, '/account', { cookie: `${SESSION_COOKIE}=unknown` }), /Signed out/)
    const response = await signIn(app, { user: '<b>mallory</b>', password: TASK_APP_PASSWORD })
    const cookie = (response.headers.getSetCookie()[0] ?? '').split(';')[0] ?? ''
    assert.match(await html(app, '/account', { cookie }), /Signed in as &lt;b&gt;mallory&lt;\/b&gt;/)
  })

  test('serves a service worker for the whole origin, and the page that registers it', async (t) => {
    const app = await start(t)
    assert.equal(await html(app, '/service-worker'), SERVICE_WORKER_PAGE)
    const worker = await fetch(`${app.url}/service-worker.js`)
    assert.equal(worker.headers.get('content-type'), 'text/javascript; charset=utf-8')
    assert.equal(await worker.text(), SERVICE_WORKER)
    assert.doesNotThrow(() => new Function(SERVICE_WORKER))
  })

  test('the app counts every request it receives', async (t) => {
    const app = await start(t)
    assert.equal(app.requests(), 0)
    await html(app, '/')
    const missing = await fetch(`${app.url}/nowhere`)
    await missing.body?.cancel()
    assert.equal(app.requests(), 2)
  })

  test('serves the choices and scroll pages, and counts clicks on the locked setting and asks for more items', async (t) => {
    const app = await start(t)
    assert.equal(await html(app, '/actions/choices'), CHOICES_PAGE)
    assert.equal(await html(app, '/actions/scroll'), SCROLL_PAGE)
    for (const markup of [CHOICES_PAGE, SCROLL_PAGE]) assert.doesNotMatch(markup, /https?:\/\//)
    assert.equal((await fetch(`${app.url}${TOGGLE_PATH}`, { method: 'POST' })).status, 204)
    assert.equal((await fetch(`${app.url}${MORE_PATH}`, { method: 'POST' })).status, 204)
    assert.equal((await fetch(`${app.url}${MORE_PATH}`, { method: 'POST' })).status, 204)
    assert.deepEqual([app.toggles(), app.loads()], [1, 2])
  })

  test('the titles pages lead on as they say, and the echo page writes the title it was given as text', async (t) => {
    const app = await start(t)
    assert.equal(await html(app, '/titles'), TITLES_PAGE)
    assert.equal(await html(app, '/titles/next'), NEXT_TITLE_PAGE)
    assert.equal(await html(app, '/titles/redirect'), REDIRECTING_PAGE)
    const chain = await fetch(`${app.url}/titles/chain`, { redirect: 'manual' })
    assert.deepEqual([chain.status, chain.headers.get('location')], [302, '/titles/redirect'])
    const echoed = await html(app, `/titles/echo?title=${encodeURIComponent('<b>"Bell"</b>\u0007')}`)
    assert.match(echoed, /<title>&lt;b&gt;&quot;Bell&quot;&lt;\/b&gt;\u0007<\/title>/)
  })

  test('one delivered wheel loads more items once even when growing the feed causes another scroll, and a new wheel can load again', async () => {
    const script = SCROLL_PAGE.match(/<script>([\s\S]*?)<\/script>/)?.[1]
    assert.ok(script !== undefined)
    type Wheel = { target: { closest: (selector: string) => null; localName: string } }
    const listeners = new Map<string, ((event: Wheel) => void)[]>()
    const shown = new Map<string, { textContent: string }>()
    const loaded = Promise.withResolvers<void>()
    const feed = {
      children: Array.from({ length: 20 }, () => ({ textContent: '' })),
      append(item: { textContent: string }) { this.children.push(item) },
    }
    const pending: ReturnType<typeof Promise.withResolvers<void>>[] = []
    const nodes = {
      '[data-testid="feed"]': feed,
      '[data-testid="terms"]': { addEventListener: () => {} },
      '[data-testid="accept"]': { disabled: true },
      '[data-testid="items-count"]': { set textContent(value: string) { if (value === '30') loaded.resolve() } },
    }
    runInNewContext(script, {
      document: {
        documentElement: { scrollHeight: 1200 },
        createElement: () => ({ textContent: '' }),
        querySelector(selector: string) {
          if (Object.hasOwn(nodes, selector)) return Reflect.get(nodes, selector)
          const node = shown.get(selector) ?? { textContent: '' }
          shown.set(selector, node)
          return node
        },
      },
      innerHeight: 720, scrollY: 1000,
      addEventListener(type: string, listener: (event: Wheel) => void) {
        listeners.set(type, [...(listeners.get(type) ?? []), listener])
      },
      fetch() {
        const request = Promise.withResolvers<void>()
        pending.push(request)
        return request.promise
      },
    })
    const emit = (type: string) => {
      for (const listener of listeners.get(type) ?? []) listener({ target: { closest: () => null, localName: 'body' } })
    }
    emit('wheel')
    emit('scroll')
    assert.equal(pending.length, 1)
    pending[0]!.resolve()
    await loaded.promise
    emit('scroll')
    assert.equal(pending.length, 1, 'the same wheel cannot fetch twice after the feed grows')
    emit('wheel')
    emit('scroll')
    assert.equal(pending.length, 2, 'the next wheel can fetch more')
  })
})

describe('engine expectations', () => {
  const proofs = readProofs()
  const webKitFirst = { item: 1, title: "A failed navigation is told in WebKit's words." }

  const refused: SuiteDifference = {
    engine: 'webkit',
    suite: 'browser-navigation',
    case: ['an address nobody answers fails with the browser navigation error'],
    reason: 'WebKit tells a refused connection in its own words.',
    documented: webKitFirst,
    observed: 'Could not open {origin}/: Could not connect to the server.',
  }

  const cellRefusal: ConformanceDifference = {
    engine: 'webkit',
    case: 'F8.1a',
    reason: "WebKit's accessibility tree does not name a cell from its text, so the driver refuses a cell looked up by such a name.",
    documented: webKitFirst,
    outcome: {
      status: 'error',
      class: 'unsupported',
      operation: 'toBeVisible',
      at: { holding: "getByRole('cell', { name: 'Grace Hopper' })" },
      message: "Could not look up getByRole('cell', { name: 'Grace Hopper' }): WebKit's accessibility tree does not name a cell from its text.",
    },
    facts: [
      { kind: 'detail', key: 'role', value: 'cell' },
      { kind: 'at-once', withinMs: 1000 },
    ],
  }
  const keysRefusal: ConformanceDifference = {
    engine: 'firefox',
    case: 'A5',
    reason: 'A driver refuses keyboard input to a multiple select before any key.',
    documented: { item: 1, title: 'A title keeps what `document.title` keeps.' },
    outcome: {
      status: 'error',
      class: 'unsupported',
      operation: 'select',
      at: { holding: "getByLabel('Toppings').select(['Olives', 'Basil'])" },
      message: "Not supported: selectOption\nA driver cannot select ['Olives', 'Basil'] in getByLabel('Toppings') with keys.\nChoose one option at a time.",
    },
    facts: [
      { kind: 'detail', key: 'inputSent', value: false },
      { kind: 'at-once', withinMs: 1000 },
    ],
  }

  const origin = 'http://127.0.0.1:61527'
  const chromeMessage = `Could not open ${origin}/: net::ERR_CONNECTION_REFUSED.`
  const webKitMessage = `Could not open ${origin}/: Could not connect to the server.`

  function check(engine: 'chromium' | 'firefox' | 'webkit', observed: string, declarations: readonly SuiteDifference[] = [refused]) {
    return () => assertCaseOutcome(declarations, { engine, suite: 'browser-navigation', fullName: refused.case.join(' > '), observed, chrome: chromeMessage, values: { origin } })
  }

  test('a declared outcome is held exactly: the declared value passes, and one a character off, or another engine giving it, fails', () => {
    assert.equal(check('webkit', webKitMessage)(), refused)
    assert.throws(check('webkit', webKitMessage.replace('server.', 'server')), assert.AssertionError)
    assert.throws(check('webkit', `${webKitMessage} `), assert.AssertionError)
    assert.throws(check('firefox', webKitMessage), assert.AssertionError)
    assert.equal(check('firefox', chromeMessage)(), undefined)
  })

  test('a suite declaration compares every nested field and ordered value, without accepting either outcome', () => {
    const declaration: SuiteDifference = { ...refused, observed: { ok: false, failure: { class: 'unsupported', message: 'refused', details: { inputSent: false } }, heard: ['one', 'two'] } }
    const chrome = { ok: true, heard: ['one', 'two'] }
    const assertObserved = (observed: SuiteDifference['observed']) => assertCaseOutcome([declaration], { engine: 'webkit', suite: declaration.suite, fullName: declaration.case.join(' > '), observed, chrome })
    assert.equal(assertObserved(declaration.observed), declaration)
    for (const observed of [chrome, { ok: false, failure: { class: 'not_actionable', message: 'refused', details: { inputSent: false } }, heard: ['one', 'two'] }, { ok: false, failure: { class: 'unsupported', message: 'refused', details: { inputSent: true } }, heard: ['one', 'two'] }, { ok: false, failure: { class: 'unsupported', message: 'refused', details: { inputSent: false } }, heard: ['two', 'one'] }]) {
      assert.throws(() => assertObserved(observed), assert.AssertionError)
    }
  })

  test("a declaration that stops holding fails: an engine that gives Chrome's outcome for its declared case fails, saying to remove it", () => {
    assert.throws(check('webkit', chromeMessage), (error: unknown) => {
      assert.ok(error instanceof assert.AssertionError)
      assert.match(error.message, /gave Chrome's outcome, so its declared difference no longer holds: remove the declaration/)
      return true
    })
  })

  test("a declaration of Chrome's own outcome is refused, since it would declare nothing", () => {
    const same: SuiteDifference = { ...refused, observed: 'Could not open {origin}/: net::ERR_CONNECTION_REFUSED.' }
    assert.throws(check('webkit', chromeMessage, [same]), /declares Chrome's own outcome/)
    const conformanceSame = { engine: 'firefox' as const, case: 'N1', reason: 'A stand-in.', documented: webKitFirst, outcome: { status: 'passed' as const } }
    const own = conformanceCases.find((each) => each.id === 'N1')
    assert.ok(own?.kind === 'test')
    assert.equal(conformanceProblems([{ ...conformanceSame, ...(own.facts === undefined ? {} : { facts: own.facts }) }], conformanceCases).length, 1)
  })

  test('Chrome declares nothing: a declaration for it is refused, it is always held to its own outcome, and the repository declares none for it', () => {
    const forChrome = { ...refused, engine: 'chromium' }
    assert.deepEqual(declarationProblems([forChrome], proofs), [
      'chromium browser-navigation › an address nobody answers fails with the browser navigation error declares a difference for chromium, the engine every other is compared with, which declares none.',
    ])
    assert.equal(declarationProblems([{ engine: 'chrome', case: 'F8.1a', reason: refused.reason, documented: refused.documented }], proofs).length, 1)
    assert.throws(check('chromium', webKitMessage), assert.AssertionError)
    assert.equal(check('chromium', chromeMessage)(), undefined)
    const fCase = conformanceCases.find((each) => each.id === 'F8.1a')
    assert.ok(fCase?.kind === 'test')
    const declared = cellRefusal
    assert.equal(conformanceExpectation([declared], 'chrome', fCase).outcome, fCase.outcome)
    assert.equal(conformanceExpectation([declared], 'firefox', fCase).outcome, fCase.outcome)
    assert.equal(conformanceExpectation([declared], 'webkit', fCase).declaration, declared)
    assert.deepEqual(declarationProblems([...suiteDifferences, ...conformanceDifferences], proofs), [])
    assert.deepEqual(conformanceProblems(conformanceDifferences, conformanceCases), [])
  })

  test('a declaration that names no case fails: a conformance id that is not a test case, and a suite case that never asserted its outcome', () => {
    const missing = { engine: 'firefox' as const, case: 'F99.1', reason: 'A stand-in.', documented: webKitFirst, outcome: { status: 'passed' as const } }
    assert.deepEqual(conformanceProblems([missing], conformanceCases), ['firefox F99.1 names no conformance test case.'])
    assert.deepEqual(conformanceProblems([{ ...missing, case: 'R1' }], conformanceCases), ['firefox R1 names no conformance test case.'])
    assert.deepEqual(unconsulted([refused], 'browser-navigation', new Set()), [`webkit: ${refused.case.join(' > ')}`])
    assert.deepEqual(unconsulted([refused], 'browser-navigation', new Set([refused.case.join(' > ')])), [])
    assert.deepEqual(unconsulted([refused], 'browser-actions', new Set()), [])
  })

  test("a declaration cites an item of its engine's page and gives one sentence of reason", () => {
    assert.deepEqual(declarationProblems([refused], proofs), [])
    assert.deepEqual(declarationProblems([{ ...refused, documented: { item: 1, title: 'Something the page never says.' } }], proofs), [
      'webkit browser-navigation › an address nobody answers fails with the browser navigation error cites item 1, "Something the page never says.", which the "Engine differences" section of docs/compatibility/webkit.md does not hold.',
    ])
    assert.equal(declarationProblems([{ ...refused, documented: { item: 999, title: webKitFirst.title } }], proofs).length, 1)
    assert.equal(declarationProblems([{ ...refused, reason: 'Two sentences. Not one.' }], proofs).length, 1)
    assert.equal(declarationProblems([{ ...refused, reason: 'No full stop' }], proofs).length, 1)
    assert.equal(declarationProblems([refused, refused], proofs).length, 1)
  })

  test('an intentional Chrome refusal cannot be redeclared as an engine difference with literal message text', () => {
    const baseline = conformanceCases.find((each) => each.id === 'A11')
    assert.ok(baseline?.kind === 'test' && baseline.outcome.status === 'failed')
    const declaration = {
      engine: 'webkit' as const,
      case: baseline.id,
      reason: 'A stand-in.',
      documented: webKitFirst,
      outcome: {
        ...baseline.outcome,
        at: { holding: "getByTestId('tip').click({ timeout: 500 })" },
        message: "Could not click getByTestId('tip') within 500 ms: it is not visible.",
      },
      facts: baseline.facts ?? [],
    }
    assert.deepEqual(conformanceProblems([declaration], conformanceCases), [
      'webkit A11 must normally pass on Chrome; an intentional Chrome failure or refusal cannot be redeclared as an engine difference.',
    ])
  })

  test('conformance declarations cannot skip a case or replace its message with a loose matcher', () => {
    const base = { engine: 'firefox' as const, case: 'A5', reason: 'A stand-in.', documented: webKitFirst }
    for (const status of ['skipped', 'absent', 'not_run', 'passed'] as const) {
      const outcome = status === 'not_run' ? { status, class: 'unsupported' as const } : { status }
      assert.ok(conformanceProblems([{ ...base, outcome }], conformanceCases).length > 0, status)
    }
    for (const message of [/unsupported/, /^either|outcome$/, /^.*$/]) {
      assert.ok(conformanceProblems([{ ...base, outcome: { status: 'error', class: 'unsupported', operation: 'select', at: { holding: 'select' }, message } }], conformanceCases).length > 0, String(message))
    }
  })

  const wheel: ConformanceDifference = {
    engine: 'firefox',
    case: 'A7',
    reason: 'Firefox scrolls an element by at most one page for one wheel event, so a 2000 pixel turn moves the terms without reaching their end.',
    documented: { item: 5, title: 'One wheel event moves at most one page.' },
    outcome: { status: 'failed', class: 'check_failed', operation: 'toBeEnabled', at: { holding: 'toBeEnabled(' }, message: "getByTestId('accept') is disabled. Looked {looks} times in 1500 ms." },
    facts: [{ kind: 'deadline', ms: 1500 }],
  }

  test('a conformance refusal holds its literal words and class; a count is exactly the failing event count', () => {
    const refusal = keysRefusal
    assert.deepEqual(conformanceMessageProblems(refusal, refusal.outcome.message, undefined), [])
    for (const message of [refusal.outcome.message.slice(1), `${refusal.outcome.message}\n`, 'passed']) {
      assert.equal(conformanceMessageProblems(refusal, message, undefined).length, 1)
    }
    const message = "getByTestId('accept') is disabled. Looked 7 times in 1500 ms."
    assert.deepEqual(conformanceMessageProblems(wheel, message, 7), [])
    for (const count of [undefined, 0, 6, 7.5]) assert.equal(conformanceMessageProblems(wheel, message, count).length, 1)
  })

  test('a declaration that names systems holds on those alone, and one that names none is refused', () => {
    assert.equal(declaredHere({ platforms: ['darwin'] }, 'darwin'), true)
    assert.equal(declaredHere({ platforms: ['darwin'] }, 'win32'), false, 'elsewhere the case is held to Chrome')
    assert.equal(declaredHere({}, 'win32'), true)
    const home = suiteDifferences.find((each) => each.engine === 'firefox' && each.case.at(-1) === 'Home then X')
    assert.deepEqual(home?.platforms, ['darwin'], "Home moves the caret on Windows, as Chrome's does")
    const nowhere = { engine: 'firefox', suite: 'browser-actions', case: ['a case'], reason: 'A reason.', documented: { item: 1, title: 'Home moves no caret in a text field on macOS.' }, platforms: [] }
    assert.deepEqual(declarationProblems([nowhere], readProofs()), ['firefox browser-actions › a case names no system it holds on; leave platforms out for every system.'])
  })

  test('a word in braces is the value the case passes, and one it does not pass fails by name', () => {
    assert.deepEqual(filledIn({ message: 'Could not open {origin}/.', list: ['{origin}'], kept: '{{password}}', count: 1 }, { origin }), {
      message: `Could not open ${origin}/.`,
      list: [origin],
      kept: '{{password}}',
      count: 1,
    })
    assert.throws(() => filledIn('Could not open {origin}/.', {}), /names \{origin\}, and the case passes no value by that name/)
  })

  test('a run narrowed by a name pattern, a skip pattern or only is told from a whole run', () => {
    assert.equal(narrowedRun(['--test-name-pattern=titles']), true)
    assert.equal(narrowedRun(['--test-skip-pattern=titles']), true)
    assert.equal(narrowedRun(['--test-only']), true)
    assert.equal(narrowedRun(['--test-concurrency=0', '--test-isolation=process']), false)
  })

  type Ran = { code: number | null; output: string }

  function runSuite(engine: string, declaredCase: string, observed: string, extra: readonly string[] = [], catchMismatch = false, skipCase = false): Promise<Ran> {
    const file = join(repositoryRoot, 'tests/unit/engine-expectations-suite.ts')
    const { NODE_TEST_CONTEXT: _context, ...inherited } = process.env
    const env = { ...inherited, RETEST_TEST_ENGINE: engine, RETEST_EXPECTATIONS_CASE: declaredCase, RETEST_EXPECTATIONS_OBSERVED: observed, RETEST_EXPECTATIONS_CATCH: catchMismatch ? 'yes' : '', RETEST_EXPECTATIONS_SKIP: skipCase ? 'yes' : '' }
    return new Promise((resolve) => {
      execFile(process.execPath, ['--conditions=retest-source', '--test', ...extra, file], { env, timeout: 60_000 }, (error, stdout, stderr) => {
        const code = error === null ? 0 : typeof error.code === 'number' ? error.code : null
        resolve({ code, output: `${stdout}${stderr}` })
      })
    })
  }

  test('a suite holds its declarations end to end: a declared case passes, a stale one fails, and one naming no case fails the suite', async (t) => {
    await t.test('the declared outcome on its engine passes', async () => {
      const ran = await runSuite('webkit', 'a case that asserts its outcome', 'webkit')
      assert.equal(ran.code, 0, ran.output)
    })
    await t.test('Chrome is held to its own outcome beside a WebKit declaration', async () => {
      assert.equal((await runSuite('chromium', 'a case that asserts its outcome', 'chrome')).code, 0)
      assert.equal((await runSuite('chromium', 'a case that asserts its outcome', 'webkit')).code, 1)
    })
    await t.test("the engine giving Chrome's outcome fails its declared case", async () => {
      const ran = await runSuite('webkit', 'a case that asserts its outcome', 'chrome')
      assert.equal(ran.code, 1)
      assert.match(ran.output, /no longer holds: remove the declaration/)
    })
    await t.test('a case cannot catch a stale declaration and pass the suite', async () => {
      for (const observed of ['chrome', 'neither outcome']) {
        const ran = await runSuite('webkit', 'a case that asserts its outcome', observed, [], true)
        assert.equal(ran.code, 1, ran.output)
      }
    })
    await t.test('a skipped case cannot pass its declaration as checked', async () => {
      const ran = await runSuite('webkit', 'a case that asserts its outcome', 'webkit', [], false, true)
      assert.equal(ran.code, 1, ran.output)
      assert.match(ran.output, /name a case that did not assert its outcome/)
    })
    await t.test('a declaration naming no case of the suite fails the suite, naming it, on its engine and on Chrome', async () => {
      for (const engine of ['webkit', 'chromium']) {
        const ran = await runSuite(engine, 'a case that is not there', 'chrome')
        assert.equal(ran.code, 1, engine)
        assert.match(ran.output, new RegExp(`1 declarations of browser-navigation name a case that did not assert its outcome in this run on ${engine}: webkit: a case that is not there`))
      }
    })
    await t.test('a declaration naming a case that asserts nothing through it fails the suite too', async () => {
      const ran = await runSuite('webkit', 'a case that asserts nothing through it', 'chrome')
      assert.equal(ran.code, 1)
      assert.match(ran.output, /name a case that did not assert its outcome in this run on webkit: webkit: a case that asserts nothing through it/)
    })
    await t.test('a narrowed run cannot hide a declaration naming no case', async () => {
      const ran = await runSuite('webkit', 'a case that is not there', 'chrome', ['--test-name-pattern=asserts its outcome'])
      assert.equal(ran.code, 1, ran.output)
      assert.match(ran.output, /name a case that did not assert its outcome in this run on webkit: webkit: a case that is not there/)
    })
  })
})
