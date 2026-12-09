import type { TestContext } from 'node:test'
import type { OwnedPage, PageReading, TextQuery } from '../../src/driver/contract.ts'
import type { LocatorRecipe } from '../../src/protocol/locator.ts'
import type { TestResult } from '../../src/protocol/result.ts'
import type { ServeOptions } from './browser-harness.ts'
import type { DeclaredValue } from './engine-expectations.ts'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { test } from 'node:test'
import { FINDING_FRAME, FINDING_PAGE, TEST_ID_PAGE } from '../fixtures/task-app/finding-page.ts'
import { ROW_COUNT } from '../fixtures/task-app/locators-page.ts'
import { LONG_TITLE, PLAYWRIGHT_PAGE, SHADOW_PAGE } from '../fixtures/task-app/lookup-routes.ts'
import { BrowserError } from '../../src/driver/browser-error.ts'
import { observedItemLimit } from '../../src/protocol/commands.ts'
import { describeLocator } from '../../src/protocol/locator.ts'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import { observationOf } from '../support/observation.ts'
import {
  assertOk,
  awaitFirstLook,
  byLabel,
  byRole,
  byText,
  click,
  failureOf,
  fill,
  goto,
  observe,
  observeUntil,
  openApp,
  openPage,
  servePages,
  sharedBrowser,
  timed,
} from './browser-harness.ts'
import { configSource, eventsOf, resultOf, runProject, writeProject } from './cli-harness.ts'
import { engineExpectations } from './engine-expectations.ts'
import { engineUnderTest } from './engines.ts'

// Browser locators (role, label, text, concurrency), the other finders, filters and picks & R9 selector refusals,
// Playwright dialect rules / observePage, and readPage visible-text & navigation reading.

const browser = sharedBrowser()
const locatorsCase = engineExpectations('browser-locators')
const findingCase = engineExpectations('browser-finding')

// --- Locators ---

type Opener = (t: TestContext, baseUrl: string) => Promise<OwnedPage>

async function locatorsPage(t: TestContext, open: Opener = (each, baseUrl) => openPage(each, browser(), baseUrl)): Promise<OwnedPage> {
  const app = await openApp(t)
  const page = await open(t, app.url)
  assertOk(await goto(page, '/locators'))
  await awaitFirstLook(page, byRole('heading', 'Locators'))
  return page
}

async function firstPage(t: TestContext, baseUrl: string): Promise<OwnedPage> {
  const page = await browser().newPage({ baseUrl }, defaultTimeouts.setup)
  t.after(() => page.dispose(defaultTimeouts.cleanup))
  return page
}

async function texts(page: OwnedPage, locator: LocatorRecipe): Promise<string[]> {
  return (await observe(page, locator)).items.map((item) => item.text)
}

test('role finds a button by the name Chrome computes from its content, aria-label, aria-labelledby or title', async (t) => {
  const page = await locatorsPage(t, firstPage)
  assert.deepEqual(await texts(page, byRole('button', 'Save')), ['Save'])
  assert.deepEqual(await texts(page, byRole('button', 'Close dialog')), ['×'])
  assert.deepEqual(await texts(page, byRole('button', 'Archive task')), ['archive'])
  assert.deepEqual(await texts(page, byRole('button', 'Print page')), ['print'])
})

test('a name matches exactly by default: case counts, and the whole name must match', async (t) => {
  const page = await locatorsPage(t)
  assert.deepEqual(await texts(page, byRole('button', 'save')), ['save'])
  assert.deepEqual(await texts(page, byRole('button', 'SAVE')), [])
  assert.deepEqual(await texts(page, byRole('button', 'Save dra')), [])
})

test('exact: false matches a part of the name and ignoreCase: true any case, each alone or together, in document order', async (t) => {
  const page = await locatorsPage(t)
  assert.deepEqual(await texts(page, { by: 'role', role: 'button', name: 'SAVE', ignoreCase: true }), ['Save', 'save'])
  assert.deepEqual(await texts(page, byRole('button', 'Save', false)), ['Save', '  Save\n    draft  '])
  assert.deepEqual(await texts(page, byRole('button', 'SAVE', false)), [])
  assert.deepEqual(await texts(page, { by: 'role', role: 'button', name: 'SAVE', exact: false, ignoreCase: true }), ['Save', 'save', '  Save\n    draft  '])
  assert.deepEqual(await texts(page, byRole('button', 'dialog', false)), ['×'])
})

test('names are compared with the ends trimmed and each run of whitespace read as one space', async (t) => {
  const page = await locatorsPage(t)
  assert.deepEqual(await texts(page, byRole('button', 'Save draft')), ['  Save\n    draft  '])
  assert.deepEqual(await texts(page, byRole('button', '  Save \n\t draft ')), ['  Save\n    draft  '])
  assert.deepEqual(await texts(page, byRole('button', 'Archive   task')), ['archive'])
})

test("role leaves out what aria-hidden, display, hidden and visibility hide, and an inert element on Retest's own drivers; the Playwright driver finds the inert one", async (t) => {
  const page = await locatorsPage(t)
  assert.deepEqual(await observe(page, byRole('button', 'Delete')), observationOf([{ text: 'shown', visible: true }, { text: 'inert', visible: true }]))
  assertOk(await click(page, { ...byRole('button', 'Delete'), pick: 'first' }))
})

test('a name is passed to the page as a value, never read as code', async (t) => {
  const page = await locatorsPage(t)
  const tricky = `It's "quoted" \\ text`
  assert.deepEqual(await texts(page, byRole('button', tricky)), ['quoted'])
  assert.deepEqual(await texts(page, byText(tricky)), [tricky])
})

test('role without a name finds every element with it, and a role Chrome names its own way is found by its WAI-ARIA name', async (t) => {
  const page = await locatorsPage(t)
  const listItems = await observe(page, byRole('listitem'))
  assert.equal(listItems.count, ROW_COUNT)
  for (const [role, name] of [['img', 'Logo'], ['img', 'Badge'], ['math', 'Formula'], ['heading', 'Locators']] as const) {
    await t.test(`${role} ${name}`, async (each) => {
      const looked = await page.execute({ kind: 'observe', locator: byRole(role, name) }, defaultTimeouts.action)
      locatorsCase.assertOutcome(each, looked.ok && looked.kind === 'observe' ? { count: looked.observation.count } : looked, { count: 1 })
    })
  }
})

test('role finds through an open shadow root, in the order the page shows, and stays out of frames, as test id and text do', async (t) => {
  const page = await locatorsPage(t)
  const lookup = async (locator: LocatorRecipe): Promise<DeclaredValue> => {
    const looked = await page.execute({ kind: 'observe', locator }, defaultTimeouts.action)
    if (!looked.ok) return { class: looked.failure.class, message: looked.failure.message }
    return looked.kind === 'observe' ? looked.observation.items.map((item) => item.text) : looked.kind
  }
  const observed = { trees: await lookup(byRole('button', 'Tree', false)), inRoot: await lookup(byRole('button', 'Tree two')) }
  locatorsCase.assertOutcome(t, observed, { trees: ['one', 'three', 'two'], inRoot: ['two'] })
  assert.equal((await observe(page, byRole('button', 'Tree framed'))).count, 0)
})

test('an observation lists at most its limit of matches and says when more matched', async (t) => {
  const page = await locatorsPage(t)
  for (const locator of [byRole('listitem'), byText('Row')]) {
    const rows = await observe(page, locator)
    assert.equal(rows.count, ROW_COUNT)
    assert.equal(rows.items.length, observedItemLimit)
    assert.equal(rows.itemsTruncated, true)
    assert.deepEqual([rows.visible, rows.text, rows.value], [null, null, null])
  }
})

test('label finds a form control by each source of its name, and reads its value', async (t) => {
  const page = await locatorsPage(t)
  const values: [string, string][] = [
    ['Email', 'email by label for'],
    ['Full name', 'name by wrapping label'],
    ['Search tasks', 'search by title'],
    ['City', 'city by placeholder'],
    ['Phone', 'phone by aria-label'],
    ['Notes', 'notes by aria-labelledby'],
    ['Size', 'Large'],
    ['I agree', 'on'],
  ]
  const notLabels = ['Search tasks', 'City']
  for (const [label, value] of values) {
    const observation = await observe(page, label === 'Email' ? { ...byLabel(label), pick: 'first' } : byLabel(label))
    if (notLabels.includes(label)) {
      assert.equal(observation.count, 0, label)
      continue
    }
    assert.equal(observation.count, 1, label)
    assert.equal(observation.value, value, label)
  }
})

test("label finds form controls; Retest's own drivers skip a button with the same name and a hidden field, the Playwright driver finds both", async (t) => {
  const page = await locatorsPage(t)
  assert.equal((await observe(page, byRole('button', 'Email'))).count, 1)
  assert.deepEqual(await texts(page, byLabel('Email')), ['', 'email button'])
  assert.equal((await observe(page, byLabel('Hidden field'))).count, 1)
})

test('label follows the same rule: the whole name in its case, unless exact is false or ignoreCase is true', async (t) => {
  const page = await locatorsPage(t)
  assert.equal((await observe(page, byLabel('email'))).value, 'email in lower case')
  const both = await observe(page, { by: 'label', text: 'EMAIL', exact: false, ignoreCase: true })
  const emails = 3
  assert.equal(both.count, emails)
  const { value: result, ms } = await timed(fill(page, { by: 'label', text: 'EMAIL', exact: false, ignoreCase: true }, 'new@example.test', 5000))
  const failure = failureOf(result)
  assert.equal(failure.class, 'ambiguous')
  assert.equal(failure.message, `Could not fill getByLabel('EMAIL', { exact: false, ignoreCase: true }): it matches ${emails} elements, and a locator must match exactly one. Their texts are "", "" and "email button". Retest did not fill any of them.`)
  assert.ok(ms < 1000, `ambiguity should fail at once, took ${ms} ms`)
  const field = { ...byLabel('Email'), pick: 'first' as const }
  assert.equal((await observe(page, field)).value, 'email by label for')
})

test('text finds the innermost elements whose whole text matches', async (t) => {
  const page = await locatorsPage(t)
  assert.deepEqual(await texts(page, byText('Welcome back')), ['Welcome back'])
  assert.deepEqual(await texts(page, byText('Plan pro')), ['Plan pro'])
  assert.deepEqual(await texts(page, byText('pro')), ['pro'])
  assert.deepEqual(await texts(page, byText('Release notes')), ['Release notes'])
  assert.deepEqual(await texts(page, byText('notes')), ['notes'])
  assert.deepEqual(await texts(page, byText('Ship it')), ['  Ship\n    it  '])
})

test('text skips script, style, template and noscript content', async (t) => {
  const page = await locatorsPage(t)
  assert.equal((await observe(page, byText('Welcome back'))).count, 1)
  assert.equal((await observe(page, byText('/* Welcome back */'))).count, 0)
})

test('text with exact: false matches a part in its case, with ignoreCase: true in any case, and keeps only the innermost match', async (t) => {
  const page = await locatorsPage(t)
  assert.deepEqual(await texts(page, { by: 'text', text: 'PLAN', exact: false, ignoreCase: true }), ['Plan'])
  assert.deepEqual(await texts(page, byText('PLAN', false)), [])
  assert.deepEqual(await texts(page, { by: 'text', text: 'welcome', exact: false, ignoreCase: true }), ['Welcome back'])
  assert.deepEqual(await texts(page, byText('Welcome', false)), ['Welcome back'])
  assert.deepEqual(await texts(page, { by: 'text', text: 'WELCOME BACK', ignoreCase: true }), ['Welcome back'])
  assert.deepEqual(await texts(page, byText('Welcome', true)), [])
})

test('a soft hyphen or a zero-width space in the text changes none of the four ways to match it (R9)', async (t) => {
  const site = await servePages(t, { '/': '<p>Re&shy;lease notes</p><p>Data&#8203;base admin</p>' })
  const page = await openPage(t, browser(), site.url)
  assertOk(await goto(page, '/'))
  for (const [whole, part] of [['Release notes', 'Release'], ['Database admin', 'Database']] as const) {
    const ways: LocatorRecipe[] = [
      { by: 'text', text: whole },
      { by: 'text', text: whole.toLowerCase(), ignoreCase: true },
      { by: 'text', text: part, exact: false },
      { by: 'text', text: part.toLowerCase(), exact: false, ignoreCase: true },
    ]
    for (const way of ways) assert.equal((await observe(page, way)).count, 1, JSON.stringify(way))
  }
})

test('text finds hidden elements too, and reports them as not visible', async (t) => {
  const page = await locatorsPage(t)
  assert.deepEqual(await observe(page, byText('Hidden note')), observationOf([{ text: 'Hidden note', visible: false }]))
})

test('text finds through an open shadow root and stays out of frames', async (t) => {
  const page = await locatorsPage(t)
  assert.deepEqual(await texts(page, byText('two')), ['two'])
  assert.equal((await observe(page, byText('framed'))).count, 0)
  assert.equal((await observe(page, byText('Framed text'))).count, 0)
})

test('a locator resolves afresh for every command, so a changed name is found by its new name', async (t) => {
  const page = await locatorsPage(t)
  assertOk(await click(page, byRole('button', 'Start')))
  await observeUntil(page, byRole('button', 'Stop'), (seen) => seen.count === 1)
  assert.equal((await observe(page, byRole('button', 'Start'))).count, 0)
})

test('a role that matches more than one element fails an action at once', async (t) => {
  const page = await locatorsPage(t)
  const { value: result, ms } = await timed(click(page, { by: 'role', role: 'button', name: 'save', exact: false, ignoreCase: true }, 5000))
  const failure = failureOf(result)
  assert.equal(failure.class, 'ambiguous')
  assert.deepEqual(failure.details, { count: 3 })
  assert.match(failure.message, /^Could not click getByRole\('button', \{ name: 'save', exact: false, ignoreCase: true \}\): it matches 3 elements/)
  assert.ok(ms < 1000, `took ${ms} ms`)
})

test('the task page can be driven by role, label and text alone', async (t) => {
  const app = await openApp(t)
  const page = await openPage(t, browser(), app.url)
  assertOk(await goto(page, '/'))
  await awaitFirstLook(page, byLabel('Title'))
  assertOk(await fill(page, byLabel('Title'), 'Release checklist'))
  assertOk(await click(page, byRole('button', 'Save')))
  await observeUntil(page, byText('Release checklist'), (seen) => seen.count === 1 && seen.visible === true)
  assert.equal((await observe(page, byLabel('Title'))).value, 'Release checklist')
  assert.equal(app.submissions(), 1)
})

test('an action on a locator that matches nothing fails as not found when the time runs out', async (t) => {
  const site = await servePages(t, { '/': '<!doctype html><title>Absent targets</title><button>Present</button><label>Name<input></label><p>Caption</p>' })
  const page = await openPage(t, browser(), site.url)
  assertOk(await goto(page, '/'))
  for (const locator of [byRole('button', 'Missing'), byLabel('Missing'), byText('Missing')]) {
    await t.test(describeLocator(locator), async () => {
      const failure = failureOf(await click(page, locator, 300))
      assert.equal(failure.class, 'not_found')
      assert.match(failure.message, /no element matched within 300 ms/)
    })
  }
})

const manyButtons = 400

async function counts(page: OwnedPage, locators: readonly LocatorRecipe[], pauseMs: number): Promise<number[]> {
  const looks: Promise<number>[] = []
  for (const [index, locator] of locators.entries()) {
    if (index > 0 && pauseMs > 0) await new Promise((resolve) => setTimeout(resolve, pauseMs))
    looks.push(page.execute({ kind: 'observe', locator }, 10_000).then((result) => {
      assert.ok(result.ok && result.kind === 'observe', JSON.stringify(result))
      return result.observation.count
    }))
  }
  return Promise.all(looks)
}

test('two or three looks at once, started together or a few milliseconds apart, each count every one of hundreds of matches', async (t) => {
  const buttons = Array.from({ length: manyButtons }, (_, index) => `<button>Item ${index}</button><span>filler ${index}</span>`).join('')
  const site = await servePages(t, { '/': `<!doctype html><title>Many</title><body>${buttons}</body>` })
  const page = await openPage(t, browser(), site.url)
  assertOk(await goto(page, '/'))
  const all = byRole('button')
  const last = byRole('button', `Item ${manyButtons - 1}`)
  const named = byRole('button', 'Item', false)
  for (const pauseMs of [0, 0, 0, 1, 2, 5, 8, 12, 16, 20, 30, 50]) {
    assert.deepEqual(await counts(page, [all, last], pauseMs), [manyButtons, 1], `two looks ${pauseMs} ms apart`)
    assert.deepEqual(await counts(page, [all, last, named], pauseMs), [manyButtons, 1, manyButtons], `three looks ${pauseMs} ms apart`)
  }
})

// --- Playwright dialect rules & observePage ---

const playwrightDialect = (recipe: LocatorRecipe): LocatorRecipe => ({ ...recipe, dialect: 'playwright' })

test("a label by Playwright's rules also finds what aria-label or aria-labelledby names, on any element, where Retest's own finds only form controls", async (t) => {
  const site = await servePages(t, { '/': PLAYWRIGHT_PAGE })
  const page = await openPage(t, browser(), site.url)
  assertOk(await goto(page, '/'))
  const unread: LocatorRecipe = { by: 'label', text: 'unread', exact: false }
  assert.deepEqual([(await observe(page, playwrightDialect(unread))).count, (await observe(page, playwrightDialect(unread))).text], [1, '3'])
  assert.equal((await observe(page, { ...unread, ignoreCase: true })).count, 1)
  const summary: LocatorRecipe = { by: 'label', text: 'Order summary' }
  assert.equal((await observe(page, playwrightDialect(summary))).text, '2 tasks')
  assert.equal((await observe(page, summary)).count, 1)
  const search: LocatorRecipe = { by: 'label', text: 'Search tasks' }
  assert.equal((await observe(page, playwrightDialect(search))).count, 0)
})

test("a locator by Playwright's rules looks inside an open shadow root, as Playwright does and Retest's own does", async (t) => {
  const site = await servePages(t, { '/': SHADOW_PAGE })
  const page = await openPage(t, browser(), site.url)
  assertOk(await goto(page, '/'))
  const inside: LocatorRecipe = { by: 'text', text: 'inside', exact: false }
  assert.deepEqual((await observe(page, playwrightDialect(inside))).items, [{ text: 'Inside', visible: true }])
  assertOk(await click(page, playwrightDialect({ by: 'role', role: 'button', name: 'Outside' })))
  assertOk(await click(page, playwrightDialect({ by: 'role', role: 'button', name: 'Inside' })))
  assert.equal((await observe(page, { by: 'text', text: 'Inside' })).count, 1)
})

test('a look at the page reads the whole address, query and fragment included, and the whole title, past what Retest records', async (t) => {
  const site = await servePages(t, { '/tasks?tab=open': `<!doctype html><title>${LONG_TITLE}</title><p>Tasks</p>` })
  const page = await openPage(t, browser(), site.url)
  assertOk(await goto(page, '/tasks?tab=open#top'))
  const look = await page.execute({ kind: 'observePage' }, defaultTimeouts.action)
  assert.ok(look.ok && look.kind === 'observePage', JSON.stringify(look))
  assert.deepEqual(look.observation, { url: `${site.url}/tasks?tab=open#top`, title: LONG_TITLE })
  assert.equal(look.page?.url, `${site.url}/tasks`)
})

// --- readPage ---

const readMs = 5000

async function readSitePage(t: TestContext, pages: Record<string, string>, options?: ServeOptions): Promise<{ url: string; page: OwnedPage }> {
  const site = await servePages(t, pages, options)
  const page = await openPage(t, browser(), site.url)
  assertOk(await goto(page, '/'))
  return { url: site.url, page }
}

function textQuery(text: string, ignoreCase = false): TextQuery {
  return { text, ignoreCase }
}

async function readUntil(page: OwnedPage, queries: readonly TextQuery[], until: (reading: PageReading) => boolean): Promise<PageReading> {
  const end = performance.now() + 5000
  for (;;) {
    const reading = await page.readPage(queries, readMs)
    if (until(reading)) return reading
    if (performance.now() > end) assert.fail(`the page still reads ${JSON.stringify(reading)}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

test('the visible text of the top-level document is read as a person reads it, whitespace normalised, and only the answers leave the page', async (t) => {
  const { url, page } = await readSitePage(t, {
    '/': `<!doctype html><body>
      <p>Your   order
      is placed.</p>
      <p style="display: none">display none</p><p style="visibility: hidden">visibility hidden</p><p hidden>hidden attribute</p>
      <iframe srcdoc="<p>inside a frame</p>"></iframe>
      <div id="host"></div><div id="slotted"><span>light child</span></div>
      <script>
        document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = '<p>inside a shadow root</p>'
        document.getElementById('slotted').attachShadow({ mode: 'open' }).innerHTML = '<b>around the slot</b><slot></slot>'
      </script></body>`,
  })
  const queries = [
    textQuery('Your order is placed.'),
    textQuery('  order\tis  '),
    textQuery('YOUR ORDER', true),
    textQuery('YOUR ORDER'),
    textQuery('display none'),
    textQuery('visibility hidden'),
    textQuery('hidden attribute'),
    textQuery('inside a frame'),
    textQuery('inside a shadow root'),
    textQuery('around the slot'),
    textQuery('light child'),
  ]
  assert.deepEqual(await page.readPage(queries, readMs), {
    url: `${url}/`,
    navigating: false,
    found: [true, true, true, false, false, false, false, false, false, false, true],
  })
})

test('the address is the main frame origin and path as of its latest commit, without its query or fragment', async (t) => {
  const moving = `<!doctype html><button data-testid="move" onclick="history.pushState(null, '', '/moved?token=1#top')">Move</button>`
  const { url, page } = await readSitePage(t, { '/': moving, '/?code=1234': moving })
  assertOk(await goto(page, '/?code=1234#part'))
  assert.equal((await page.readPage([], readMs)).url, `${url}/`)
  assertOk(await click(page, 'move'))
  await readUntil(page, [], (reading) => reading.url === `${url}/moved`)
})

test('a document about to be replaced is not read: the reading says the page is opening another, then reads the one that arrives', async (t) => {
  const release = Promise.withResolvers<void>()
  const elsewhere = await servePages(t, { '/': '<!doctype html><p>Arrived</p>' }, { hold: () => release.promise })
  const { url, page } = await readSitePage(t, {
    '/': `<!doctype html><p>Leaving</p><script>addEventListener('load', () => { location.href = ${JSON.stringify(`${elsewhere.url}/`)} })</script>`,
  })
  const queries = [textQuery('Leaving'), textQuery('Arrived')]
  const pending = await readUntil(page, queries, (reading) => reading.navigating)
  assert.deepEqual(pending, { url: `${url}/`, navigating: true, found: [] })
  release.resolve()
  const arrived = await readUntil(page, queries, (reading) => !reading.navigating && reading.url === `${elsewhere.url}/`)
  assert.deepEqual(arrived.found, [false, true])
})

test('reading sends no input, and moves nothing', async (t) => {
  const { page } = await readSitePage(t, {
    '/': `<!doctype html><input data-testid="field"><p data-testid="heard"></p><script>
      const heard = []
      for (const type of ['keydown', 'pointerdown', 'mousedown', 'click', 'focusin', 'input']) {
        addEventListener(type, () => { heard.push(type); document.querySelector('[data-testid="heard"]').textContent = heard.join(' ') }, true)
      }
    </script>`,
  })
  assert.deepEqual((await page.readPage([textQuery('anything')], readMs)).found, [false])
  assert.equal((await observe(page, 'heard')).text, '')
})

test('a page a dialog holds cannot be read, and the error says why', async (t) => {
  const { page } = await readSitePage(t, {
    '/': `<!doctype html><button data-testid="warn" onclick="alert('Careful')">Warn</button>`,
  })
  assert.ok(page.armDialog !== undefined && page.answerDialog !== undefined)
  const arming = page.armDialog(2000)
  assert.ok(arming.ok)
  const clicked = click(page, 'warn', 2000)
  const opened = await arming.opened
  assert.ok(opened.ok)
  await assert.rejects(
    page.readPage([textQuery('Warn')], 1000),
    (error) => error instanceof BrowserError && error.failure.class === 'not_actionable' && /read the page/.test(error.failure.message),
  )
  assert.deepEqual(await page.answerDialog(opened.dialog.id, { accept: true }, 1000), { ok: true })
  assertOk(await clicked)
})

test('a document with no body says so, and finds nothing', async (t) => {
  const { url, page } = await readSitePage(t, {
    '/': '<!doctype html><title>Feed</title><body><p>Release checklist</p><script>document.body.remove()</script></body>',
  })
  assert.deepEqual(await page.readPage([textQuery('Release checklist'), textQuery('anything', true)], readMs), {
    url: `${url}/`,
    title: 'Feed',
    navigating: false,
    found: [false, false],
    body: false,
  })
})

// --- The other finders, filters and picks & R9 selector refusals ---

type FindingCase = { readonly name: string; readonly body: string; readonly refused?: RegExp; readonly fails?: true }

function ownTextPseudoClass(name: string): RegExp {
  return new RegExp(`^Refused: R9 whole-text\\nlocator\\(\\) takes a CSS or XPath selector, received ".+"\\. :${name} is Playwright's own, not CSS, which matches part of a text and ignores case, and Retest does not take it\\.\\n`)
}

const findingCases: readonly FindingCase[] = [
  {
    name: 'getByRole asks for a level and for states',
    body: `  await expect(page.getByRole('heading', { level: 2 })).toHaveText('Level two')
  await expect(page.getByRole('heading', { level: 3 })).toHaveText('Level three')
  await expect(page.getByRole('checkbox', { checked: true })).toHaveCount(1)
  await expect(page.getByRole('checkbox', { name: 'Remember me', checked: true })).toBeChecked()
  await expect(page.getByRole('checkbox', { name: 'Newsletter', checked: false })).toHaveCount(1)
  await expect(page.getByRole('button', { pressed: true })).toHaveText('Bold')
  await expect(page.getByRole('button', { expanded: true })).toHaveText('Menu')
  await expect(page.getByRole('button', { expanded: false })).toHaveText('More')
  await expect(page.getByRole('button', { name: 'Send' })).toHaveCount(2)
  await expect(page.getByRole('button', { name: 'Send', disabled: true })).toBeDisabled()
  await expect(page.getByRole('button', { name: 'Send', disabled: false })).toBeEnabled()
  await expect(page.getByRole('tab', { selected: true })).toHaveText('One')
  await expect(page.getByRole('button', { name: 'Hidden action' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Hidden action', includeHidden: true })).toHaveCount(1)`,
  },
  {
    name: 'getByRole matches a description whole and case-sensitive unless exact is false or ignoreCase is true (R9)',
    body: `  await expect(page.getByRole('button', { description: 'Charges your card' })).toHaveText('Pay')
  await expect(page.getByRole('button', { description: 'Charges' })).toHaveCount(0)
  await expect(page.getByRole('button', { description: 'charges your card' })).toHaveCount(0)
  await expect(page.getByRole('button', { description: 'Charges your card', exact: false })).toHaveText(['Pay', 'Refund'])
  await expect(page.getByRole('button', { description: 'charges your card', exact: false })).toHaveCount(0)
  await expect(page.getByRole('button', { description: 'charges YOUR card', ignoreCase: true })).toHaveText('Pay')
  await expect(page.getByRole('button', { description: /again$/ })).toHaveText('Refund')
  await expect(page.getByRole('button', { name: /^pay$/i, description: 'Charges your card' })).toHaveCount(1)`,
  },
  {
    name: 'getByAltText and getByTitle read the attribute whole, case and all, unless exact is false or ignoreCase is true (R9)',
    body: `  await expect(page.getByAltText('Company logo')).toHaveCount(2)
  await expect(page.getByAltText('Company')).toHaveCount(0)
  await expect(page.getByAltText('company LOGO', { exact: false, ignoreCase: true })).toHaveCount(4)
  await expect(page.getByAltText('Company logo', { exact: false })).toHaveCount(3)
  await expect(page.getByAltText('company LOGO', { ignoreCase: true })).toHaveCount(3)
  await expect(page.getByAltText(/mark$/)).toHaveCount(1)
  await expect(page.getByAltText('Company logo').first()).toBeVisible()
  await expect(page.getByTitle('Close panel')).toHaveText('×')
  await expect(page.getByTitle('Close')).toHaveCount(0)
  await expect(page.getByTitle('close PANEL', { exact: false, ignoreCase: true })).toHaveCount(3)
  await expect(page.getByTitle(/now$/)).toHaveText('⨯')`,
  },
  {
    name: 'getByText, a role name, filter() and the text checks take exact and ignoreCase apart (R9)',
    body: `  const groceries = page.getByRole('list', { name: 'Groceries' })
  await expect(groceries.getByText('Milk')).toHaveText('Milk')
  await expect(groceries.getByText('MILK', { ignoreCase: true })).toHaveText(['Milk', 'milk'])
  await expect(groceries.getByText('milk', { exact: false })).toHaveText(['Not milk', 'milk', 'Oat milk'])
  await expect(groceries.getByText('MILK', { exact: false, ignoreCase: true })).toHaveCount(4)
  await expect(page.getByRole('button', { name: 'subscribe' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'SUBSCRIBE', ignoreCase: true })).toHaveText('Subscribe')
  await expect(page.getByRole('button', { name: 'Sub', exact: false })).toHaveText('Subscribe')
  await expect(page.getByRole('button', { name: 'sub', exact: false })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'sub', exact: false, ignoreCase: true })).toHaveText('Subscribe')
  await expect(groceries.getByRole('listitem').filter({ hasText: 'MILK', ignoreCase: true })).toHaveText(['Milk', 'milk'])
  await expect(groceries.getByRole('listitem').first()).toHaveText('MILK', { ignoreCase: true })
  await expect(groceries.getByRole('listitem').nth(3)).toContainText('MILK', { ignoreCase: true })`,
  },
  {
    name: 'XPath finds from the page, and from each element a locator keeps',
    body: `  await expect(page.locator('//ul[@aria-label="Groceries"]/li')).toHaveCount(6)
  await expect(page.locator('xpath=//ul[@aria-label="Groceries"]/li[1]')).toHaveText('Milk')
  await expect(page.locator('(//ul[@aria-label="Groceries"]/li)[last()]')).toHaveText('Eggs Gone')
  await expect(page.getByRole('list', { name: 'Groceries' }).locator('//li')).toHaveCount(6)
  await expect(page.getByRole('list', { name: 'Groceries' }).locator('xpath=./li[2]')).toHaveText('Not milk')
  await expect(page.getByText('Bread').locator('..')).toHaveText('Bread Remove')`,
  },
  {
    name: 'filter keeps matches by has, hasNot, hasText and hasNotText, its text whole and case-sensitive (R9)',
    body: `  const items = page.getByRole('list', { name: 'Groceries' }).getByRole('listitem')
  await expect(items.filter({ hasText: 'Milk' })).toHaveText('Milk')
  await expect(items.filter({ hasText: 'milk' })).toHaveText('milk')
  await expect(items.filter({ hasText: 'Oat milk' })).toHaveCount(1)
  await expect(items.filter({ hasText: 'Bread' })).toHaveCount(0)
  await expect(items.filter({ hasText: /milk/i })).toHaveCount(4)
  await expect(items.filter({ hasNotText: 'Milk' })).toHaveCount(5)
  await expect(items.filter({ hasNotText: /milk/i })).toHaveText(['Bread Remove', 'Eggs Gone'])
  await expect(items.filter({ has: page.getByRole('button', { name: 'Remove' }) })).toHaveText('Bread Remove')
  await expect(items.filter({ hasNot: page.getByRole('button') })).toHaveCount(5)
  await expect(items.filter({ has: page.locator('del') })).toHaveText('Eggs Gone')
  await expect(items.filter({ has: page.getByText('Bread'), hasText: /remove/i })).toHaveCount(1)
  await expect(items.filter({ has: page.getByText('Bread'), hasNotText: /remove/i })).toHaveCount(0)`,
  },
  {
    name: 'locator takes the options filter takes',
    body: `  await expect(page.locator('ul[aria-label="Groceries"] li', { hasText: 'Milk' })).toHaveText('Milk')
  await expect(page.locator('ul[aria-label="Groceries"] li', { has: page.locator('button') })).toHaveText('Bread Remove')
  await expect(page.locator('//ul[@aria-label="Groceries"]/li', { hasNotText: /milk/i })).toHaveCount(2)`,
  },
  {
    name: 'filter keeps the shown copies with visible: true and the hidden ones with false, as toBeVisible judges them',
    body: `  const saves = page.getByTestId('copy-save')
  await expect(saves).toHaveCount(2)
  await expect(saves.filter({ visible: true })).toHaveText('Save')
  await expect(saves.filter({ visible: false })).toBeHidden()
  await expect(saves.filter({ visible: true, hasText: 'Save on a phone' })).toHaveCount(0)
  const notes = page.getByTestId('copy-note')
  await expect(notes.filter({ visible: true })).toHaveText('Shown note')
  await expect(notes.filter({ visible: false })).toHaveCount(2)
  await expect(notes.filter({ visible: false }).first()).toBeHidden()
  await saves.filter({ visible: true }).click()
  await expect(page.getByRole('status')).toHaveText('Saved')`,
  },
  {
    name: 'and keeps what both find, and or adds what either finds, in the order the page shows them',
    body: `  await expect(page.getByRole('button').and(page.getByTitle('Subscribe'))).toHaveText('Join')
  await expect(page.getByRole('button', { name: 'Accept' }).or(page.getByText('Nothing to accept'))).toHaveText('Nothing to accept')
  await expect(page.getByRole('button', { name: 'Subscribe' }).or(page.getByRole('button', { name: 'Join' }))).toHaveText(['Join', 'Subscribe'])
  await expect(page.getByRole('button', { name: 'Join' }).and(page.getByText('Subscribe'))).toHaveCount(0)`,
  },
  {
    name: 'first, last and nth choose again from what the choice before kept',
    body: `  const items = page.getByRole('list', { name: 'Groceries' }).getByRole('listitem')
  await expect(items.first().nth(0)).toHaveText('Milk')
  await expect(items.first().nth(1)).toHaveCount(0)
  await expect(items.nth(4).last()).toHaveText('Bread Remove')
  await expect(items.last().first()).toHaveText('Eggs Gone')
  await expect(items.filter({ hasText: /milk/i }).nth(1)).toHaveText('Not milk')
  await expect(items.filter({ hasText: /milk/i }).last().nth(-1)).toHaveText('Oat milk')`,
  },
  {
    name: 'an action takes the one element a filter, and() or a choice leaves',
    body: `  await page.getByRole('button').and(page.getByTitle('Subscribe')).click()
  await expect(page.getByRole('status')).toHaveText('Joined')
  await page.getByRole('button', { name: /^(Join|Subscribe)$/ }).last().nth(0).click()
  await expect(page.getByRole('status')).toHaveText('Subscribed')
  const items = page.getByRole('list', { name: 'Groceries' }).getByRole('listitem')
  await items.filter({ hasText: /bread/i }).getByRole('button', { name: 'Remove' }).click()
  await expect(items).toHaveCount(5)`,
  },
  {
    name: 'filter, and and or inside a frame read their locators in the frame',
    body: `  const card = page.frameLocator('iframe[title="Card"]')
  await expect(card.locator('body').filter({ has: card.getByRole('button', { name: 'Pay now' }) })).toHaveCount(1)
  await expect(card.locator('body').filter({ hasNot: card.getByRole('button') })).toHaveCount(0)
  await expect(card.getByRole('button').and(card.getByText('Pay now'))).toHaveText('Pay now')
  await expect(card.getByRole('button').or(card.getByText('Total $42.00'))).toHaveText(['Pay now', 'Total $42.00'])
  await expect(card.locator('//p', { hasText: 'Total $42.00' })).toBeVisible()`,
  },
  {
    name: "locator() refuses Playwright's :has-text() by name, on a page whose \"Not saved\" it would match (R9)",
    refused: /^Refused: R9 whole-text\nlocator\(\) takes a CSS or XPath selector, received "p:has-text\(\\"Saved\\"\)"\. :has-text is Playwright's own, not CSS, which matches part of a text and ignores case, and Retest does not take it\.\nUse getByText\(\) or filter\(\{ hasText \}\) instead, which match whole text\. Raw Playwright access has :has-text: give the test \{ raw: true \} and call page\.raw\(\)\.$/,
    body: `  await expect(page.locator('p:has-text("Saved")')).toBeVisible()`,
  },
  {
    name: "locator() refuses Playwright's :has-text() written with an escape inside the name, on a list whose \"Not saved\" it would match (R9)",
    refused: ownTextPseudoClass('has-text'),
    body: `  await expect(page.locator('li:has\\\\-text("Saved")')).toHaveCount(1)`,
  },
  {
    name: "locator() refuses Playwright's :text() written with a hex escape for its first letter, on a list whose \"Not saved\" it would match (R9)",
    refused: ownTextPseudoClass('text'),
    body: `  await expect(page.locator('li:\\\\74 ext("Saved")')).toHaveCount(1)`,
  },
  {
    name: "locator() refuses Playwright's :has-text() written with a hex escape for its last letter, on a list whose \"Not saved\" it would match (R9)",
    refused: ownTextPseudoClass('has-text'),
    body: `  await expect(page.locator('li:has-tex\\\\74 ("Saved")')).toHaveCount(1)`,
  },
  {
    name: "locator() refuses Playwright's :has-text() written with a comment after the colon, on a list whose \"Not saved\" it would match (R9)",
    refused: ownTextPseudoClass('has-text'),
    body: `  await expect(page.locator('li:/**/has-text("Saved")')).toHaveCount(1)`,
  },
  {
    name: "locator() refuses Playwright's :has-text() written with a quote inside a comment, on a list whose \"Not saved\" it would match (R9)",
    refused: ownTextPseudoClass('has-text'),
    body: `  await expect(page.locator('/*"*/li:has-text("Saved")/*"*/')).toHaveCount(1)`,
  },
  {
    name: 'a pattern with the u or v flag and a quote keeps the steps after it, which find what they say',
    body: `  const items = page.getByRole('list', { name: 'Quotes' }).getByRole('listitem')
  const found = items.filter({ hasText: /Ada's task/u })
  await expect(found.filter({ hasText: "Ada's task Done" })).toHaveCount(1)
  await expect(found.filter({ hasText: /Done/ })).toHaveCount(1)
  await expect(found.filter({ hasText: 'Done' })).toHaveCount(0)`,
  },
  {
    name: 'a negative check after a pattern with the u or v flag and a quote fails where the item is there',
    fails: true,
    body: `  const found = page.getByRole('list', { name: 'Quotes' }).getByRole('listitem').filter({ hasText: /Ada's task/u })
  await expect(found.filter({ hasText: "Ada's task Done" })).toHaveCount(0)`,
  },
  {
    name: 'a pattern with the u or v flag and a double quote keeps the steps after it, which find what they say',
    body: `  const items = page.getByRole('list', { name: 'Quotes' }).getByRole('listitem')
  const found = items.filter({ hasText: /Say "hi"/u })
  await expect(found.filter({ hasText: 'Say "hi" Done' })).toHaveCount(1)
  await expect(found.filter({ hasText: /Done/ })).toHaveCount(1)
  await expect(found.filter({ hasText: 'Done' })).toHaveCount(0)`,
  },
  {
    name: 'a negative check after a pattern with the u or v flag and a double quote fails where the item is there',
    fails: true,
    body: `  const found = page.getByRole('list', { name: 'Quotes' }).getByRole('listitem').filter({ hasText: /Say "hi"/u })
  await expect(found.filter({ hasText: 'Say "hi" Done' })).toHaveCount(0)`,
  },
  {
    name: 'a pattern with the u or v flag and a backtick keeps the steps after it, which find what they say',
    body: `  const items = page.getByRole('list', { name: 'Quotes' }).getByRole('listitem')
  const found = items.filter({ hasText: /Run \`make\`/v })
  await expect(found.filter({ hasText: 'Run \`make\` Done' })).toHaveCount(1)
  await expect(found.filter({ hasText: /Done/ })).toHaveCount(1)
  await expect(found.filter({ hasText: 'Done' })).toHaveCount(0)`,
  },
  {
    name: 'a negative check after a pattern with the u or v flag and a backtick fails where the item is there',
    fails: true,
    body: `  const found = page.getByRole('list', { name: 'Quotes' }).getByRole('listitem').filter({ hasText: /Run \`make\`/v })
  await expect(found.filter({ hasText: 'Run \`make\` Done' })).toHaveCount(0)`,
  },
  {
    name: 'a pattern with the u or v flag and a >> keeps the steps after it, which find what they say',
    body: `  const items = page.getByRole('list', { name: 'Quotes' }).getByRole('listitem')
  const found = items.filter({ hasText: /a >> b/v })
  await expect(found.filter({ hasText: 'Pipe a >> b Done' })).toHaveCount(1)
  await expect(found.filter({ hasText: /Done/ })).toHaveCount(1)
  await expect(found.filter({ hasText: 'Done' })).toHaveCount(0)`,
  },
  {
    name: 'a negative check after a pattern with the u or v flag and a >> fails where the item is there',
    fails: true,
    body: `  const found = page.getByRole('list', { name: 'Quotes' }).getByRole('listitem').filter({ hasText: /a >> b/v })
  await expect(found.filter({ hasText: 'Pipe a >> b Done' })).toHaveCount(0)`,
  },
  {
    name: "locator() refuses an engine of Playwright's that runs in the page's own world (R6)",
    refused: /^locator\(\) takes a CSS or XPath selector, received "_react=Checkout"\. _react= is one of Playwright's selector engines, which Retest does not take/,
    body: `  await expect(page.locator('_react=Checkout')).toHaveCount(0)`,
  },
  {
    name: "locator() refuses Retest's own look engine by name, which would answer a match on any page",
    refused: /^locator\(\) takes a CSS or XPath selector, received "\*retest-look=n"\. \*retest-look= is one of Playwright's selector engines/,
    body: `  await expect(page.locator('*retest-look=n')).toHaveCount(1)`,
  },
  {
    name: 'a locator nested two levels deep is refused by name, with what to write instead',
    refused: /^filter\(\{ has \}\) takes a locator that holds no has, hasNot, and\(\) or or\(\) of its own: Retest nests locators one level deep\. Chain the locators instead, each finding inside the one before, as in filter\(\{ has: page\.getByRole\('cell'\)\.getByRole\('button'\) \}\)\. Raw Playwright access has locators nested deeper: give the test \{ raw: true \} and call page\.raw\(\)\.$/,
    body: `  const items = page.getByRole('list', { name: 'Groceries' }).getByRole('listitem')
  await expect(items.filter({ has: page.locator('span').filter({ has: page.getByRole('button') }) })).toHaveCount(0)`,
  },
  {
    name: 'frameLocator finds a frame as frame(locator()) does',
    body: `  await expect(page.frameLocator('iframe[title="Card"]').getByRole('button', { name: 'Pay now' })).toHaveText('Pay now')
  await expect(page.frame(page.locator('iframe[title="Card"]')).getByText('Total $42.00')).toBeVisible()
  await expect(page.getByRole('main').frameLocator('iframe').getByText('Total $42.00')).toBeVisible()`,
  },
]

const testIdCases: readonly FindingCase[] = [
  {
    name: "getByTestId reads the attribute the config names, whole and case-sensitive, as Playwright's does",
    body: `  await expect(page.getByTestId('save')).toHaveText('Save')
  await expect(page.getByTestId('Save')).toHaveText('Save in capitals')
  await expect(page.getByTestId('task')).toHaveCount(0)
  await expect(page.getByTestId('say "hi"')).toHaveText('Hello')
  await page.getByTestId('save').click()
  await expect(page.getByRole('status')).toHaveText('Saved')`,
  },
  {
    name: 'getByTestId takes a RegExp, searched for with its own flags (R9)',
    body: `  await expect(page.getByTestId(/^task-/)).toHaveCount(2)
  await expect(page.getByTestId(/^task-/i)).toHaveCount(3)
  await expect(page.getByTestId(/task/)).toHaveCount(3)
  await expect(page.getByTestId(/^save$/)).toHaveText('Save')`,
  },
  {
    name: "getByText finds a submit button by its value, as Playwright's does",
    body: `  await expect(page.getByText('Send form')).toHaveCount(1)
  await expect(page.getByText('Send')).toHaveCount(0)`,
  },
]

function findingTestFile(path: string, chosen: readonly FindingCase[]): string {
  return `import { expect, test } from 'retest'

test.beforeEach(async ({ page }) => {
  await page.goto(${JSON.stringify(path)})
})
${chosen.map((each) => `\ntest(${JSON.stringify(each.name)}, async ({ page }) => {\n${each.body}\n})\n`).join('')}`
}

async function checkFindingCases(t: TestContext, results: readonly TestResult[], chosen: readonly FindingCase[]): Promise<void> {
  for (const each of chosen) {
    const result = results.find((found) => found.name === each.name)
    assert.ok(result !== undefined, each.name)
    await t.test(each.name, (sub) => {
      const observed: Record<string, string> = result.failure === undefined ? { status: result.status } : { status: result.status, failure: result.failure.class }
      const expected: Record<string, string> = each.refused !== undefined ? { status: 'failed', failure: 'usage' } : each.fails === true ? { status: 'failed', failure: 'check_failed' } : { status: 'passed' }
      if (result.failure !== undefined) sub.diagnostic(`the test's failure: ${result.failure.message}`)
      findingCase.assertOutcome(sub, observed, expected)
      if (each.refused !== undefined) assert.match(result.failure?.message ?? '', each.refused)
      else if (each.fails === true) assert.match(result.failure?.message ?? '', /\) matched 1 element, expected 0\. Looked \d+ times? in \d+ ms\.$/)
      else assert.equal(result.failure, undefined, result.failure?.message)
    })
  }
}

test("role options, alt text, titles, XPath, filters, picks and frames find what they name, and a form Retest refuses fails at the call", async (t) => {
  const pages = await servePages(t, { '/finding': FINDING_PAGE, '/finding-frame': FINDING_FRAME })
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { web: ${engineUnderTest().target(`baseUrl: ${JSON.stringify(pages.url)}`)} } }`),
    'tests/finding.retest.ts': findingTestFile('/finding', findingCases),
  })
  const run = await runProject(t, root)
  const results = resultOf(run).files.flatMap((file) => file.tests)
  assert.deepEqual(results.map((each) => each.name), findingCases.map((each) => each.name))
  await checkFindingCases(t, results, findingCases)
  assert.equal(run.exit.code, 1, run.stderr)
  const passed = eventsOf(run.events, 'assertion.passed')
  const chosen = passed.find((event) => event.locator?.by === 'pick')
  assert.deepEqual(chosen?.locator, {
    by: 'pick',
    pick: 0,
    within: [
      { by: 'role', role: 'list', name: 'Groceries' },
      { by: 'role', role: 'listitem', pick: 'first' },
    ],
  })
  const clicks = eventsOf(run.events, 'action.completed').filter((event) => event.command === 'click')
  assert.deepEqual(
    clicks.map((event) => event.locator),
    [
      { by: 'filter', visible: true, within: [{ by: 'testId', value: 'copy-save' }] },
      { by: 'and', locator: [{ by: 'title', text: 'Subscribe' }], within: [{ by: 'role', role: 'button' }] },
      { by: 'pick', pick: 0, within: [{ by: 'role', role: 'button', name: { pattern: '^(Join|Subscribe)$', flags: '' }, pick: 'last' }] },
      {
        by: 'role',
        role: 'button',
        name: 'Remove',
        within: [{ by: 'role', role: 'list', name: 'Groceries' }, { by: 'role', role: 'listitem' }, { by: 'filter', hasText: { pattern: 'bread', flags: 'i' } }],
      },
    ],
  )
})

test("getByTestId reads the config's attribute and takes a RegExp, and getByText a submit button's value", async (t) => {
  const pages = await servePages(t, { '/test-ids': TEST_ID_PAGE })
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{ testIdAttribute: 'data-test', apps: { web: ${engineUnderTest().target(`baseUrl: ${JSON.stringify(pages.url)}`)} } }`),
    'tests/test-ids.retest.ts': findingTestFile('/test-ids', testIdCases),
  })
  const run = await runProject(t, root)
  const results = resultOf(run).files.flatMap((file) => file.tests)
  assert.deepEqual(results.map((each) => each.name), testIdCases.map((each) => each.name))
  await checkFindingCases(t, results, testIdCases)
  assert.equal(run.exit.code, 0, run.stderr)
  const clicks = eventsOf(run.events, 'action.completed').filter((event) => event.command === 'click')
  assert.deepEqual(clicks.map((event) => event.locator), [{ by: 'testId', value: 'save' }])
})

test('a whole-text finder that finds nothing says what it found, and never a text that holds a secret (R9)', async (t) => {
  // The secret's value is made for this run alone, so no file holds it.
  const value = `v${randomBytes(6).toString('hex')}`
  const page = `<!doctype html><title>Near</title><a href="#">Sign in to Acme</a><button>sign up</button><p>Welcome ${value} back</p><p>HELLO ${value.toUpperCase()}</p>`
  const site = await servePages(t, { '/': page })
  const finds = (name: string, text: string): string => `test(${JSON.stringify(name)}, async ({ page }) => {\n  await page.goto('/')\n  await expect(page.getByText(${JSON.stringify(text)})).toBeVisible({ timeout: 500 })\n})\n`
  const root = await writeProject(t, {
    'retest.config.ts': configSource(`{ apps: { web: ${engineUnderTest().target(`baseUrl: ${JSON.stringify(site.url)}`)} }, secrets: { password: env('RETEST_NEAR_SECRET') } }`),
    'tests/near.retest.ts': `import { expect, test } from 'retest'\n${finds('part', 'Sign in')}${finds('case', 'Sign up')}${finds('secret', 'Welcome')}${finds('secret in capitals', 'hello')}`,
  })
  const run = await runProject(t, root, { reporter: 'human', env: { RETEST_NEAR_SECRET: value } })
  assert.match(run.stdout, /\n {4}No element has the text "Sign in"\. Found "Sign in to Acme"\. Your text is a part of it\.\n/)
  assert.match(run.stdout, /\n {4}No element has the text "Sign up"\. Found "sign up"\. It differs only in case\.\n/)
  assert.match(run.stdout, /\n {4}getByText\('Welcome'\) matched no element\./)
  assert.match(run.stdout, /\n {4}getByText\('hello'\) matched no element\./)
  const written = `${run.stdout}${run.stderr}${JSON.stringify(run.events)}${JSON.stringify(run.result)}`
  assert.equal(written.toLowerCase().includes(value.toLowerCase()), false, 'the secret is in no output')
})

