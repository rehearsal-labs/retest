import type { TestContext } from 'node:test'
import type { BrowserCommand, NewPageOptions, OwnedBrowser, OwnedPage, RequestResult } from '../../src/driver/contract.ts'
import type { PictureRequest } from '../../src/driver/screenshot.ts'
import type { DriverDeclaration, NamedCapability } from '../../src/driver/capabilities.ts'
import type { CommandResult } from '../../src/protocol/commands.ts'
import type { Failure } from '../../src/protocol/failures.ts'
import type { FieldFact, FieldRead, PageLook } from '../../src/media/policy.ts'
import type { LocatorRecipe } from '../../src/protocol/locator.ts'
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { BrowserError } from '../../src/driver/browser-error.ts'
import { capabilityNames } from '../../src/driver/capabilities.ts'
import { playwrightCapabilities } from '../../src/driver/playwright/capabilities.ts'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import { readPng } from '../../src/shared/png.ts'
import { byTestId, byText, closeMs, observe, openApp, scratchFolder, servePages, setupMs, sharedBrowser } from './browser-harness.ts'
import { engineUnderTest } from './engines.ts'

// What a web driver declares is what it does (SURFACE.md part 5), on the engine under test, with the driver the switch
// chooses: every declared capability is called on a real page and works, and every capability it does not declare,
// asked of the page directly, past the runner, is refused with the one error naming that capability. That the runner
// never asks the driver for an undeclared capability is held by tests/unit/runner-capabilities.test.ts.

const browser = sharedBrowser()
const engine = engineUnderTest().name
const actionMs = defaultTimeouts.action

// The driver's own declaration on this engine and system, as the driver exports it.
function expectedDeclaration(): DriverDeclaration {
  return playwrightCapabilities(engine)
}

const page = String.raw`<!doctype html><title>Capabilities</title>
<button data-testid="button" onclick="document.querySelector('[data-testid=status]').textContent = 'clicked'">Go</button>
<button data-testid="twice" ondblclick="document.querySelector('[data-testid=status]').textContent = 'twice'">Twice</button>
<input data-testid="field" aria-label="Field">
<input type="password" data-testid="password" aria-label="Password">
<select data-testid="choice" aria-label="Choice"><option>One</option><option>Two</option></select>
<input type="checkbox" data-testid="box" aria-label="Box">
<div data-testid="scroller" style="height: 40px; overflow: auto"><div style="height: 400px">Tall</div></div>
<div data-testid="source" draggable="true" style="width: 80px; height: 30px">Card</div>
<div data-testid="target" style="width: 120px; height: 60px" ondragover="event.preventDefault()" ondrop="event.preventDefault(); document.querySelector('[data-testid=status]').textContent = 'dropped'">Column</div>
<input type="file" data-testid="upload" aria-label="Upload">
<iframe data-testid="frame" srcdoc="<button>Inside</button>"></iframe>
<div id="host"></div>
<p data-testid="status"></p>
<script>document.querySelector('#host').attachShadow({ mode: 'open' }).innerHTML = '<span>Shadow text</span>'</script>`

// A red box that slides without end, for a picture that stops animations: stopped, the box is at its start.
const sliding = String.raw`<!doctype html><title>Sliding</title>
<style>@keyframes slide { from { left: 0 } to { left: 300px } }
#box { position: absolute; top: 0; left: 0; width: 40px; height: 40px; background: rgb(255,0,0); animation: slide 1s linear infinite }</style>
<body style="margin:0;background:#fff"><div id="box"></div></body>`

type Context = { readonly t: TestContext; readonly page: OwnedPage; readonly browser: OwnedBrowser; readonly url: string; readonly folder: string }

const framed: LocatorRecipe = { by: 'role', role: 'button', name: 'Inside', frame: [{ by: 'testId', value: 'frame' }] }

async function ok(asked: Promise<{ ok: boolean }> | { ok: boolean }, what: string): Promise<void> {
  const answer = await asked
  assert.equal(answer.ok, true, `${what}: ${JSON.stringify(answer)}`)
}

function run(page: OwnedPage, command: BrowserCommand): Promise<CommandResult> {
  return page.execute(command, actionMs)
}

// Opens a page of the browser with these options, then disposes of it.
async function opens(context: Context, options: Omit<NewPageOptions, 'baseUrl'>): Promise<OwnedPage> {
  const opened = await context.browser.newPage({ baseUrl: context.url, ...options }, setupMs)
  context.t.after(() => opened.dispose(closeMs))
  return opened
}

type Picture = ReturnType<typeof readPng>

// A picture the page takes for a comparison, read as pixels.
async function pictureOf(page: OwnedPage, request: PictureRequest): Promise<Picture> {
  assert.ok(page.takePicture !== undefined, 'the page takes pictures')
  const taken = await page.takePicture(request, actionMs)
  assert.ok(taken.ok && 'png' in taken, JSON.stringify(taken.ok ? taken : taken.failure))
  return readPng(taken.png)
}

// How many pixels of a picture `wanted` takes, by colour and by column.
function pixelsOf(picture: Picture, wanted: (red: number, green: number, blue: number, x: number) => boolean): number {
  let count = 0
  for (let at = 0; at < picture.data.length; at += 4) {
    if (wanted(picture.data[at] ?? 0, picture.data[at + 1] ?? 0, picture.data[at + 2] ?? 0, (at / 4) % picture.width)) count += 1
  }
  return count
}

const touchScreen = { viewport: { width: 412, height: 915 }, deviceScaleFactor: 2, touch: true, isMobile: false }

// How each capability is called on a real page and seen to work.
const probes: Readonly<Partial<Record<NamedCapability, (context: Context) => Promise<void>>>> = {
  click: async ({ page }) => {
    await ok(run(page, { kind: 'click', locator: byTestId('button') }), 'click')
    assert.equal((await observe(page, 'status')).text, 'clicked')
  },
  doubleClick: async ({ page }) => {
    await ok(run(page, { kind: 'click', locator: byTestId('twice'), method: 'dblclick', clickCount: 2 }), 'dblclick')
    assert.equal((await observe(page, 'status')).text, 'twice')
  },
  clickAt: async ({ page }) => {
    await ok(run(page, { kind: 'click', locator: byTestId('button'), position: { x: 2, y: 2 } }), 'click at a point')
    assert.equal((await observe(page, 'status')).text, 'clicked')
  },
  tap: async (context) => {
    // A tap needs a touch screen, which the driver declares on every engine; a phone's layout is its own capability, and
    // on WebKit a page it zooms out to fit takes no tap (webkit.md item 8).
    const touched = await opens(context, { emulation: touchScreen })
    await ok(run(touched, { kind: 'goto', url: '/' }), 'goto')
    await ok(run(touched, { kind: 'tap', locator: byTestId('button') }), 'tap')
  },
  hover: ({ page }) => ok(run(page, { kind: 'hover', locator: byTestId('button') }), 'hover'),
  holdKeys: async ({ page }) => {
    await ok(run(page, { kind: 'press', key: 'Shift', stroke: 'down' }), 'keyboard.down')
    await ok(run(page, { kind: 'press', key: 'Shift', stroke: 'up' }), 'keyboard.up')
  },
  typeKeys: async ({ page }) => {
    await ok(run(page, { kind: 'fill', locator: byTestId('field'), value: 'Ada', sequentially: true }), 'pressSequentially')
    assert.equal((await observe(page, 'field')).value, 'Ada')
  },
  fill: ({ page }) => ok(run(page, { kind: 'fill', locator: byTestId('field'), value: 'Ada' }), 'fill'),
  // Lane D6: focus() moves the keyboard's focus to the element, and a key then goes there.
  focus: async ({ page }) => {
    assert.ok(page.executeAdded !== undefined, 'the page takes the added commands')
    await ok(page.executeAdded({ kind: 'focus', locator: byTestId('field') }, actionMs), 'focus')
    await ok(run(page, { kind: 'press', key: 'KeyQ' }), 'a key on the page')
    assert.equal((await observe(page, 'field')).value, 'q')
  },
  press: ({ page }) => ok(run(page, { kind: 'press', locator: byTestId('field'), key: 'End' }), 'press'),
  selectOption: ({ page }) => ok(run(page, { kind: 'select', locator: byTestId('choice'), choices: [{ label: 'Two' }] }), 'select'),
  check: ({ page }) => ok(run(page, { kind: 'check', locator: byTestId('box') }), 'check'),
  scroll: ({ page }) => ok(run(page, { kind: 'scroll', locator: byTestId('scroller'), x: 0, y: 20 }), 'scroll'),
  dragTo: ({ page }) => ok(run(page, { kind: 'dragTo', locator: byTestId('source'), target: byTestId('target') }), 'dragTo'),
  setInputFiles: async ({ page, folder }) => {
    const path = join(folder, 'notes.txt')
    await writeFile(path, 'notes')
    await ok(run(page, { kind: 'setInputFiles', locator: byTestId('upload'), files: [{ path: 'notes.txt', folder }], paths: [path], mimeTypes: [null] }), 'setInputFiles')
  },
  navigate: async ({ page }) => {
    await ok(run(page, { kind: 'reload' }), 'reload')
    await ok(run(page, { kind: 'goto', url: '/' }), 'goto')
  },
  // Lane D6: a navigation waits for the load state the test names, and the page answers when it has reached one.
  loadStates: async ({ page }) => {
    assert.ok(page.executeAdded !== undefined, 'the page takes the added commands')
    await ok(page.execute({ kind: 'goto', url: '/', waitUntil: 'domcontentloaded' }, defaultTimeouts.navigation), 'goto to domcontentloaded')
    await ok(page.executeAdded({ kind: 'observeLoadState', state: 'load' }, actionMs), 'the load state load')
  },
  // Lane D6: a goto sends the Referer the test gives, which the task app's page shows as it received it.
  referer: async ({ page, t }) => {
    const app = await openApp(t)
    await ok(page.execute({ kind: 'goto', url: `${app.url}/reads/referer`, referer: 'https://example.com/from' }, defaultTimeouts.navigation), 'goto with a referer')
    assert.equal((await observe(page, 'referer')).text, 'https://example.com/from')
  },
  address: ({ page }) => ok(run(page, { kind: 'observePage' }), 'observePage'),
  title: ({ page }) => ok(run(page, { kind: 'observePage' }), 'observePage'),
  dialogs: async ({ page }) => {
    const arming = page.armDialog?.(300)
    assert.equal(arming?.ok, true, JSON.stringify(arming))
    if (arming?.ok === true) assert.equal((await arming.opened).ok, false, 'no dialog opened, and the wait ended')
  },
  filePicker: async ({ page }) => {
    assert.ok(page.files !== undefined, 'the page catches file pickers')
    page.files.armFileChooser().release()
  },
  downloads: async (context) => {
    const saving = await opens(context, { downloads: context.folder })
    assert.equal(typeof saving.files?.onDownload, 'function', 'the page tells of downloads')
  },
  windows: async ({ page }) => {
    const stop = new AbortController()
    const arming = await page.armPopup?.({ timeoutMs: 300, setupMs, signal: stop.signal }) // the wait is meant to end with no window
    assert.equal(arming?.ok, true, JSON.stringify(arming))
    if (arming?.ok === true) await arming.opened
  },
  frames: async ({ page }) => assert.equal((await observe(page, framed)).count, 1),
  shadowRoots: async ({ page }) => assert.equal((await observe(page, byText('Shadow text'))).count, 1),
  routes: async ({ page }) => {
    await ok(await (page.addRouteIn?.('page', '**/never', { status: 204 }, actionMs) ?? { ok: false }), 'addRouteIn')
    await ok(await (page.removeRoutesIn?.('page', '**/never', actionMs) ?? { ok: false }), 'removeRoutesIn')
  },
  proxy: async (context) => {
    // WebKit on Windows keeps one proxy for its whole browser, so a page with another proxy than an open page's is refused
    // there as one case of the capability: the probe's own page goes first.
    await context.page.dispose(closeMs)
    await opens(context, { proxy: { server: 'http://127.0.0.1:9', bypass: ['<-loopback>'] } })
  },
  emulation: async (context) => {
    await opens(context, { emulation: { viewport: { width: 500, height: 400 }, deviceScaleFactor: 1, touch: false, isMobile: false } })
  },
  touch: async (context) => {
    await opens(context, { emulation: touchScreen })
  },
  mobileLayout: async (context) => {
    await opens(context, { emulation: { ...touchScreen, isMobile: true } })
  },
  savedState: async (context) => {
    const state = await context.page.captureState(actionMs)
    await opens(context, { storageState: state })
  },
  secretFill: async ({ page, url }) => {
    await ok(run(page, { kind: 'fill', locator: byTestId('field'), value: 'hunter2-not-real', secret: 'password', allowedOrigins: [new URL(url).origin] }), 'a secret fill')
  },
  // Lane D7 (C-063, C-064): the page's next secret fill reads the field the secret goes into, before the first key and
  // again after the last, and tells whether the field masks what is typed. driver-playwright-pictures-fields holds what
  // the pixel policy does with those reads in a run that records.
  secretFieldMask: async ({ page, url }) => {
    assert.ok(page.watchSecretFill !== undefined, 'the page reads the field a secret goes into')
    const found: { fact: FieldFact; readUs: number }[] = []
    const reads: FieldRead[] = []
    const looks: PageLook[] = []
    let firstRead: (read: FieldRead) => void = () => undefined
    const read = new Promise<FieldRead>((resolve) => {
      firstRead = resolve
    })
    const clock = (): number => Math.round(performance.now() * 1000)
    const before = clock()
    page.watchSecretFill({
      clock,
      found: (fact, readUs) => {
        found.push({ fact, readUs })
      },
      read: (answer) => {
        reads.push(answer)
        firstRead(answer)
        return 'done'
      },
      looking: () => true,
      look: (answer) => {
        looks.push(answer)
        return 'done'
      },
    })
    await ok(run(page, { kind: 'fill', locator: byTestId('password'), value: 'hunter2-not-real', secret: 'password', allowedOrigins: [new URL(url).origin] }), 'a watched secret fill')
    assert.deepEqual(found.map(({ fact }) => fact), [{ kind: 'web', engine, element: 'input', inputType: 'password' }], 'the field read before the first key')
    assert.ok((found[0]?.readUs ?? 0) >= before, 'read on the clock it was given')
    const bound = new AbortController()
    const after = await Promise.race([read, delay(actionMs, undefined, { signal: bound.signal }).then(() => assert.fail('no read of the field came after the last key'))]) // a bound on the wait for the read, which comes at once
    bound.abort()
    // A field that holds nothing reads as empty, so masks also says the keys went in.
    assert.deepEqual([after.state, after.changed], ['masks', false])
    assert.ok(after.sentUs <= after.answeredUs, JSON.stringify(after))
    assert.equal(reads.length, 1, 'a read answered done is the last')
    assert.deepEqual(looks.map((look) => look.state), ['clear'], 'the page was looked at, and a look answered done is the last')
  },
  elementPicture: async ({ page }) => {
    assert.ok(page.takePicture !== undefined, 'the page takes pictures')
    const taken = await page.takePicture({ locator: byTestId('button') }, actionMs)
    assert.equal(taken.ok, true, JSON.stringify(taken.ok ? 'taken' : taken.failure))
  },
  // Lane D7, C-061: a mask is painted over the element it names, in the colour asked.
  maskedPicture: async ({ page }) => {
    const green = (red: number, greenness: number, blue: number): boolean => red === 0 && greenness === 255 && blue === 0
    assert.equal(pixelsOf(await pictureOf(page, {}), green), 0, 'nothing of the page is that green')
    assert.ok(pixelsOf(await pictureOf(page, { mask: [byTestId('button')], maskColor: '#00ff00' }), green) > 100, 'the mask covers the button')
  },
  // Lane D7, C-060: an endless animation is stopped for the picture, which shows it at its start; the caret is hidden.
  stillPicture: async ({ page }) => {
    await ok(run(page, { kind: 'goto', url: '/sliding' }), 'goto')
    const still = await pictureOf(page, { animations: 'disabled', caret: 'hide' })
    const red = (redness: number, green: number, blue: number): boolean => redness > 200 && green < 60 && blue < 60
    assert.ok(pixelsOf(still, red) > 1000, 'the box is in the picture')
    assert.equal(pixelsOf(still, (redness, green, blue, x) => red(redness, green, blue) && x >= 40), 0, 'the box is at its start')
  },
  // Lane D7, C-061: a page at a device scale factor of 2 is taken at CSS scale, one pixel for each CSS pixel, as
  // Playwright takes it unless asked for the device's scale.
  cssScalePicture: async (context) => {
    const sharp = await opens(context, { emulation: { viewport: { width: 300, height: 200 }, deviceScaleFactor: 2, touch: false, isMobile: false } })
    await ok(run(sharp, { kind: 'goto', url: '/' }), 'goto')
    const device = await pictureOf(sharp, { scale: 'device' })
    const css = await pictureOf(sharp, { scale: 'css' })
    assert.deepEqual([device.width, device.height, css.width, css.height], [600, 400, 300, 200])
  },
  layout: ({ page }) => ok(run(page, { kind: 'observeLayout', locator: byTestId('button') }), 'observeLayout'),
  // Lane D1: a locator form only a driver that declares locatorForms finds, such as a filter; browser-finding holds the rest.
  locatorForms: ({ page }) => ok(run(page, { kind: 'observe', locator: { by: 'filter', hasNotText: 'Nothing', within: [byTestId('button')] } }), 'a filter'),
  // Lane D6: a look reads facts of the element for a read of the test's, such as whether it is editable.
  elementReads: async ({ page }) => {
    const looked = await run(page, { kind: 'observe', locator: byTestId('field'), facts: { editable: true } })
    assert.ok(looked.ok && looked.kind === 'observe', JSON.stringify(looked))
    assert.equal(looked.observation.facts?.editable, 'editable', JSON.stringify(looked.observation))
  },
  elementIdentity: async ({ page }) => {
    assert.ok('readElements' in page && typeof page.readElements === 'function', 'the page reads elements by key')
  },
}

// Capabilities that are a behaviour rather than a call, each held by its own suites on every engine.
const heldElsewhere: Readonly<Partial<Record<NamedCapability, string>>> = {
  popupBlocker: 'tests/integration/browser-popups.test.ts and headless-shell-parity.test.ts',
  keyGuard: 'tests/integration/driver-playwright-guard*.test.ts and the input guard cases of browser-actions.test.ts',
  liveFrames: 'tests/integration/recording-*.test.ts and driver-playwright-capture.test.ts',
  consoleRecords: 'tests/integration/diagnostics-*.test.ts',
  networkRecords: 'tests/integration/diagnostics-*.test.ts',
  // Lane D9: raw access is a browser launched for one test alone and shared with its process, which a page alone has none of.
  raw: 'tests/integration/driver-playwright-raw.test.ts',
  // Part 4 of 0.7: Playwright's own page.mouse, page.clock and page.request, run by a test file on a real page.
  mouse: 'tests/integration/playwright-calls.test.ts',
  clock: 'tests/integration/playwright-calls.test.ts',
  requests: 'tests/integration/playwright-calls.test.ts',
}

// How each capability is asked of the page directly, past the runner, so a driver that lacks it answers by itself.
const asked: Readonly<Partial<Record<NamedCapability, (context: Context) => Promise<Failure>>>> = {
  tap: async ({ page }) => refusedBy(run(page, { kind: 'tap', locator: byTestId('button') })),
  dragTo: async ({ page }) => refusedBy(run(page, { kind: 'dragTo', locator: byTestId('source'), target: byTestId('target') })),
  dialogs: async ({ page }) => {
    const arming = page.armDialog?.(300)
    assert.ok(arming !== undefined && !arming.ok, JSON.stringify(arming))
    return arming.failure
  },
  routes: async ({ page }) => refusedBy(page.addRouteIn?.('page', '**/never', { status: 204 }, actionMs) ?? Promise.resolve({ ok: true as const })),
  frames: async ({ page }) => refusedBy(run(page, { kind: 'click', locator: framed })),
  layout: async ({ page }) => refusedBy(run(page, { kind: 'observeLayout', locator: byTestId('button') })),
  proxy: (context) => refusedOpening(context, { proxy: { server: 'http://127.0.0.1:9', bypass: [] } }),
  touch: (context) => refusedOpening(context, { emulation: touchScreen }),
  mobileLayout: (context) => refusedOpening(context, { emulation: { viewport: { width: 412, height: 915 }, deviceScaleFactor: 2, touch: false, isMobile: true } }),
}

async function refusedBy(answering: Promise<CommandResult | RequestResult>): Promise<Failure> {
  const answer = await answering
  if (answer.ok) assert.fail(`expected a refusal, received ${JSON.stringify(answer)}`)
  return answer.failure
}

async function refusedOpening(context: Context, options: Omit<NewPageOptions, 'baseUrl'>): Promise<Failure> {
  try {
    const opened = await context.browser.newPage({ baseUrl: context.url, ...options }, setupMs)
    await opened.dispose(closeMs)
  } catch (error) {
    assert.ok(error instanceof BrowserError, String(error))
    return error.failure
  }
  assert.fail('the page opened with options its driver did not declare')
}

async function context(t: TestContext): Promise<Context> {
  const site = await servePages(t, { '/': page, '/sliding': sliding })
  const folder = await scratchFolder(t)
  const opened = await browser().newPage({ baseUrl: site.url }, setupMs)
  t.after(() => opened.dispose(closeMs))
  await ok(opened.execute({ kind: 'goto', url: '/' }, defaultTimeouts.navigation), 'goto')
  return { t, page: opened, browser: browser(), url: site.url, folder }
}

test(`the browser and its pages give the declaration the driver exports, on ${engine}`, async (t) => {
  const { page } = await context(t)
  const expected = expectedDeclaration()
  assert.equal(browser().capabilities, expected)
  assert.equal(page.capabilities, expected)
  t.diagnostic(`${expected.who} declares ${[...expected.capabilities].join(', ')}`)
})

test(`every capability the driver declares on ${engine} works on a real page`, async (t) => {
  const declared = expectedDeclaration()
  for (const capability of capabilityNames.filter((name) => declared.capabilities.has(name))) {
    const probe = probes[capability]
    if (probe === undefined) {
      assert.ok(heldElsewhere[capability] !== undefined, `${capability} is declared, and nothing here or elsewhere calls it`)
      continue
    }
    await t.test(capability, async (t) => probe(await context(t)))
  }
})

test(`every capability the driver does not declare on ${engine} is refused with the one error, naming it`, async (t) => {
  const declared = expectedDeclaration()
  for (const capability of capabilityNames.filter((name) => !declared.capabilities.has(name))) {
    const ask = asked[capability]
    if (ask === undefined) continue
    await t.test(capability, async (t) => {
      const failure = await ask(await context(t))
      assert.equal(failure.class, 'unsupported')
      assert.match(failure.message, new RegExp(`^Not supported: ${capability}\\n`))
      assert.equal(failure.details?.['capability'], capability)
      assert.equal(failure.details?.['driver'], declared.driver)
      assert.equal(failure.details?.['inputSent'], false)
    })
  }
})
