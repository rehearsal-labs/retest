import type { Observation, ObservedItem } from '../../src/protocol/commands.ts'
import type { LayoutLook, MeasuredElement } from '../../src/protocol/layout.ts'
import type { ImageState, ObservedFacts } from '../../src/protocol/look-facts.ts'
import type { LocatorCheckRecord, PageCheckRecord } from '../../src/protocol/locator-checks.ts'
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { retestChromiumCapabilities } from '../../src/browser/capabilities.ts'
import { isNotSupported } from '../../src/driver/capabilities.ts'
import { expect } from '../../src/index.ts'
import { webDriverAgentCapabilities } from '../../src/native/capabilities.ts'
import { layoutCheck, layoutRequest, misaligned } from '../../src/protocol/layout-checks.ts'
import { imageLoaded, locatorCheck, lookFactsFor, pageCheck, patternWithCase } from '../../src/protocol/locator-checks.ts'
import { noLookFacts } from '../../src/protocol/look-facts.ts'
import { rawAccessHas } from '../../src/protocol/raw-access.ts'
import { lookFactsRefusal } from '../../src/runner/check-facts.ts'
import { Redactor } from '../../src/runner/redactor.ts'
import { callLoosely } from '../support/api/call-loosely.ts'
import { inProcessRun } from '../support/api/in-process-run.ts'
import { observationOf } from '../support/observation.ts'

// Lane D2: how Retest's own process judges Playwright's checks (C-048 to C-050), on looks made up here.

const file = 'tests/unit/assertions-playwright-checks.test.ts'
const locator = "getByTestId('x')"
const shown = (...texts: string[]): ObservedItem[] => texts.map((text) => ({ text, visible: true }))
const none = observationOf([])
const one = (text = 'x', facts?: ObservedFacts): Observation => ({ ...observationOf(shown(text)), ...(facts === undefined ? {} : { facts }) })
const two = observationOf(shown('a', 'b'))
const passes = (record: LocatorCheckRecord, observation: Observation): boolean => locatorCheck(record).passes(observation)

describe('C-048: the options a state matcher takes turn it around, under its own name', () => {
  test('toBeVisible({ visible: false }) is toBeHidden, and its negation needs the one match to show', () => {
    const hiddenOne = observationOf([{ text: 'x', visible: false }])
    const check = locatorCheck({ matcher: 'toBeVisible', visible: false })
    assert.deepEqual([check.passes(none), check.passes(hiddenOne), check.passes(one()), check.passes(two)], [true, true, false, false])
    assert.deepEqual([check.matcher, check.expected, check.single], ['toBeVisible', 'hidden', true])
    const negated = locatorCheck({ matcher: 'toBeVisible', visible: false, not: true })
    assert.deepEqual([negated.passes(one()), negated.passes(none), negated.matcher], [true, false, 'not.toBeVisible'])
  })

  test('toBeChecked({ checked: false }), toBeEnabled({ enabled: false }) and toBeAttached({ attached: false })', () => {
    const unchecked = observationOf(shown('x'), null, { checked: false })
    const checked = observationOf(shown('x'), null, { checked: true })
    const notCheckable = observationOf(shown('x'), null, { checked: null })
    const check = locatorCheck({ matcher: 'toBeChecked', checked: false })
    assert.deepEqual([check.passes(unchecked), check.passes(checked), check.passes(notCheckable), check.expected], [true, false, false, 'unchecked'])
    assert.equal(check.mismatch(checked, locator), `${locator} is checked.`)
    const disabled = observationOf(shown('x'), null, { enabled: false })
    assert.deepEqual([passes({ matcher: 'toBeEnabled', enabled: false }, disabled), passes({ matcher: 'toBeEnabled', enabled: false }, one())], [true, false])
    const attached = locatorCheck({ matcher: 'toBeAttached' })
    assert.deepEqual([attached.passes(one()), attached.passes(none), attached.single], [true, false, true])
    const detached = locatorCheck({ matcher: 'toBeAttached', attached: false })
    assert.deepEqual([detached.passes(none), detached.passes(one()), detached.expected], [true, false, 'detached'])
    assert.equal(detached.mismatch(one(), locator), `${locator} is attached.`)
    assert.equal(passes({ matcher: 'toBeAttached', not: true }, none), true, 'no element is not attached')
  })

  test('ignoreCase compares a string in any case, and adds or takes off the i flag of a RegExp', () => {
    const milk = one('Milk')
    assert.equal(passes({ matcher: 'toHaveText', text: 'MILK', ignoreCase: true }, milk), true)
    assert.equal(passes({ matcher: 'toHaveText', text: 'MILK' }, milk), false, 'whole and case-sensitive unless the test says otherwise (R9)')
    assert.equal(passes({ matcher: 'toContainText', text: 'ILK', ignoreCase: true }, milk), true)
    assert.equal(passes({ matcher: 'toHaveText', pattern: { pattern: 'milk', flags: '' }, ignoreCase: true }, milk), true)
    assert.equal(passes({ matcher: 'toHaveText', pattern: { pattern: 'milk', flags: 'i' }, ignoreCase: false }, milk), false)
    assert.deepEqual(patternWithCase({ pattern: 'a', flags: 'gi' }, false), { pattern: 'a', flags: 'g' })
    assert.deepEqual(patternWithCase({ pattern: 'a', flags: 'g' }, undefined), { pattern: 'a', flags: 'g' })
    assert.equal(passes({ matcher: 'toHaveText', texts: ['milk', 'bread'], ignoreCase: true }, observationOf(shown('Milk', 'Bread'))), true)
    assert.match(locatorCheck({ matcher: 'toContainText', text: 'a', ignoreCase: true }).comparison ?? '', /^any part of the text, in any case,/)
  })

  test("a list in toContainText passes when each text is in a later match than the one before, as Playwright's", () => {
    const items = observationOf(shown('Milk', 'Bread', 'Eggs'))
    assert.equal(passes({ matcher: 'toContainText', texts: ['Milk', 'Eggs'] }, items), true)
    assert.equal(passes({ matcher: 'toContainText', texts: ['il', { pattern: '^Br', flags: '' }] }, items), true)
    assert.equal(passes({ matcher: 'toContainText', texts: ['Eggs', 'Milk'] }, items), false, 'in order')
    assert.equal(passes({ matcher: 'toContainText', texts: ['Milk', 'Milk'] }, items), false, 'each in a match of its own')
    assert.equal(passes({ matcher: 'toContainText', texts: [] }, none), true)
    assert.equal(passes({ matcher: 'toContainText', texts: ['Eggs', 'Milk'], not: true }, items), true)
    assert.equal(passes({ matcher: 'toContainText', texts: ['Milk'], not: true }, none), true)
    const many = observationOf(Array.from({ length: 101 }, (_, index) => ({ text: `item ${index}`, visible: true })))
    assert.equal(passes({ matcher: 'toContainText', texts: ['item 3'] }, many), true, 'found among what Retest read')
    assert.equal(passes({ matcher: 'toContainText', texts: ['item 300'], not: true }, many), false, 'Retest cannot tell what the rest hold')
    assert.match(locatorCheck({ matcher: 'toContainText', texts: ['Eggs', 'Milk'] }).mismatch(items, locator), /expected them to hold \["Eggs","Milk"\] in order\./)
  })

  test('toHaveURL takes ignoreCase and a URLPattern, judged on the whole address', () => {
    const look = { url: 'http://127.0.0.1:4173/Tasks/7?open=1', title: 'Tasks', baseUrl: 'http://127.0.0.1:4173/' }
    const judge = (record: PageCheckRecord): boolean => pageCheck(record).passes(look)
    assert.equal(judge({ matcher: 'toHaveURL', url: '/tasks/7?open=1', ignoreCase: true }), true)
    assert.equal(judge({ matcher: 'toHaveURL', url: '/tasks/7?open=1' }), false)
    const parts = { protocol: '*', username: '*', password: '*', hostname: '*', port: '*', pathname: '/Tasks/:id', search: '*', hash: '*' }
    assert.equal(judge({ matcher: 'toHaveURL', urlPattern: parts }), true)
    assert.equal(judge({ matcher: 'toHaveURL', urlPattern: { ...parts, pathname: '/projects/:id' } }), false)
    assert.equal(pageCheck({ matcher: 'toHaveURL', urlPattern: parts }).expected, "new URLPattern({ pathname: '/Tasks/:id' })")
  })

  test('an address that matches a URLPattern only in another case passes neither way, since its ignoreCase does not cross', () => {
    const parts = { protocol: '*', username: '*', password: '*', hostname: '*', port: '*', pathname: '/login', search: '*', hash: '*' }
    const at = (path: string) => ({ url: `http://127.0.0.1:4173${path}`, title: 'Sign in', baseUrl: 'http://127.0.0.1:4173/' })
    const check = pageCheck({ matcher: 'toHaveURL', urlPattern: parts })
    const negated = pageCheck({ matcher: 'toHaveURL', urlPattern: parts, not: true })
    // Review finding 12: a pattern made with { ignoreCase: true } loses it on the way, so on /Login a negated check that
    // passed would pass only because the option was dropped.
    assert.deepEqual([check.passes(at('/Login')), negated.passes(at('/Login'))], [false, false])
    const sentence =
      "The page is at \"http://127.0.0.1:4173/Login\", which matches new URLPattern({ pathname: '/login' }) only in another case. Retest cannot read whether a URLPattern ignores case, so it judges this address neither way. Pass a RegExp instead, with the i flag to ignore case."
    assert.equal(negated.mismatch(at('/Login')), sentence)
    assert.equal(check.mismatch(at('/Login')), sentence)
    // Where case changes nothing, each is judged as before.
    assert.deepEqual([check.passes(at('/login')), negated.passes(at('/login'))], [true, false])
    assert.deepEqual([check.passes(at('/tasks')), negated.passes(at('/tasks'))], [false, true])
    assert.equal(check.mismatch(at('/tasks')), "The page is at \"http://127.0.0.1:4173/tasks\", expected it to match new URLPattern({ pathname: '/login' }).")
  })
})

describe('C-049: matchers that read one more fact of the element', () => {
  test('each asks its look for the fact it needs, and nothing more', () => {
    assert.deepEqual(lookFactsFor({ matcher: 'toHaveAttribute', name: 'href' }), { attribute: 'href' })
    assert.deepEqual(lookFactsFor({ matcher: 'toHaveCSS', name: 'color', value: 'red' }), { css: 'color' })
    assert.deepEqual(lookFactsFor({ matcher: 'toHaveClass', texts: ['a'] }), { classes: true })
    assert.deepEqual(lookFactsFor({ matcher: 'toBeInViewport' }), { viewport: true })
    assert.equal(lookFactsFor({ matcher: 'toBeVisible' }), undefined)
    assert.equal(lookFactsFor({ matcher: 'toBeAttached' }), undefined, 'the count is enough')
    assert.equal(noLookFacts({}), true)
  })

  test('toBeEditable passes on an editable element, says why another is not, and an element that is neither passes neither way', () => {
    const check = locatorCheck({ matcher: 'toBeEditable' })
    assert.equal(check.passes(one('x', { editable: 'editable' })), true)
    assert.equal(check.mismatch(one('x', { editable: 'read-only' }), locator), `${locator} is read only.`)
    assert.equal(check.mismatch(one('x', { editable: 'disabled' }), locator), `${locator} is disabled.`)
    const neither = one('x', { editable: null })
    assert.deepEqual([check.passes(neither), locatorCheck({ matcher: 'toBeEditable', not: true }).passes(neither)], [false, false])
    assert.equal(passes({ matcher: 'toBeEditable', editable: false }, one('x', { editable: 'read-only' })), true)
  })

  test('toBeEmpty, toBeFocused and toBeInViewport read their facts, and a look that read none passes neither way', () => {
    assert.equal(passes({ matcher: 'toBeEmpty' }, one('', { empty: true })), true)
    assert.equal(passes({ matcher: 'toBeEmpty', not: true }, one('x', { empty: false })), true)
    assert.equal(passes({ matcher: 'toBeFocused' }, one('x', { focused: true })), true)
    assert.equal(locatorCheck({ matcher: 'toBeFocused' }).mismatch(one('x', { focused: false }), locator), `${locator} does not hold the focus.`)
    assert.equal(passes({ matcher: 'toBeInViewport' }, one('x', { viewportRatio: 0.01 })), true)
    assert.equal(passes({ matcher: 'toBeInViewport', ratio: 0.5 }, one('x', { viewportRatio: 0.5 })), true)
    assert.equal(passes({ matcher: 'toBeInViewport', ratio: 0.5 }, one('x', { viewportRatio: 0.49 })), false)
    assert.equal(passes({ matcher: 'toBeInViewport' }, one('x', { viewportRatio: 0 })), false, 'no part shown is not in the viewport')
    assert.equal(passes({ matcher: 'toBeInViewport', not: true }, none), true, 'no element is not in the viewport')
    for (const matcher of ['toBeEmpty', 'toBeFocused', 'toBeInViewport'] as const) {
      const unread = one('x')
      assert.deepEqual([passes({ matcher }, unread), passes({ matcher, not: true }, unread)], [false, false], matcher)
      assert.match(locatorCheck({ matcher }).mismatch(unread, locator), /^Retest's look did not read the /, matcher)
    }
  })

  test("toHaveAttribute: present, a value whole and exact, a RegExp, any case; an attribute it lacks fails, and its negation passes", () => {
    const docs = one('Docs', { attribute: '/docs' })
    assert.equal(passes({ matcher: 'toHaveAttribute', name: 'href' }, docs), true)
    assert.equal(passes({ matcher: 'toHaveAttribute', name: 'href' }, one('x', { attribute: null })), false)
    assert.equal(passes({ matcher: 'toHaveAttribute', name: 'href', value: '/docs' }, docs), true)
    assert.equal(passes({ matcher: 'toHaveAttribute', name: 'href', value: ' /docs' }, docs), false, 'nothing is trimmed')
    assert.equal(passes({ matcher: 'toHaveAttribute', name: 'href', value: '/DOCS', ignoreCase: true }, docs), true)
    assert.equal(passes({ matcher: 'toHaveAttribute', name: 'href', pattern: { pattern: '^/do', flags: '' } }, docs), true)
    const lacking = one('x', { attribute: null })
    assert.equal(passes({ matcher: 'toHaveAttribute', name: 'rel', value: 'noopener', not: true }, lacking), true)
    assert.equal(locatorCheck({ matcher: 'toHaveAttribute', name: 'rel', value: 'noopener' }).mismatch(lacking, locator), `${locator} has no attribute "rel".`)
  })

  test("a password field's value attribute is withheld: its presence is known, and no value check passes either way (R1)", () => {
    const password = one('', { withheld: 'password' })
    assert.equal(passes({ matcher: 'toHaveAttribute', name: 'value' }, password), true)
    assert.equal(passes({ matcher: 'toHaveAttribute', name: 'value', value: 'hunter2' }, password), false)
    assert.equal(passes({ matcher: 'toHaveAttribute', name: 'value', value: 'hunter2', not: true }, password), false)
    assert.equal(locatorCheck({ matcher: 'toHaveAttribute', name: 'value', value: 'x' }).mismatch(password, locator), 'Retest does not read the value attribute of a password field, since a page can keep what was typed there (R1).')
  })

  test('R1 (D143, D190): a fact that holds what was typed into a password field or a secret field is withheld, and the words say which', () => {
    // The value attribute and aria-valuetext, whose purpose is the field's value, are withheld whatever they hold.
    const secret = one('', { withheld: 'secret' })
    assert.equal(passes({ matcher: 'toHaveAttribute', name: 'value', value: 'x' }, secret), false)
    assert.equal(passes({ matcher: 'toHaveAttribute', name: 'value', value: 'x', not: true }, secret), false)
    assert.equal(locatorCheck({ matcher: 'toHaveAttribute', name: 'value', value: 'x' }).mismatch(secret, locator), 'Retest does not read the value attribute of a field it typed a secret into, since the page may have changed the secret into a form no redactor finds (R1).')
    const password = one('', { withheld: 'password' })
    assert.equal(locatorCheck({ matcher: 'toHaveAttribute', name: 'aria-valuetext', value: 'x' }).mismatch(password, locator), 'Retest does not read the attribute "aria-valuetext" of a password field, since it holds what was typed there (R1).')
    // Any other fact is withheld only when it holds what the field holds, and says so, never the value: a PIN 1234 typed
    // into a field with maxlength="1234" reads as what it is.
    const holding = one('', { withheld: 'secret', holdsFieldValue: true })
    assert.equal(passes({ matcher: 'toHaveAttribute', name: 'maxlength', value: '1234' }, holding), false)
    assert.equal(passes({ matcher: 'toHaveAttribute', name: 'maxlength', value: '1234', not: true }, holding), false)
    assert.equal(passes({ matcher: 'toHaveAttribute', name: 'maxlength' }, holding), true, 'its presence is known')
    assert.equal(locatorCheck({ matcher: 'toHaveAttribute', name: 'maxlength', value: '1234' }).mismatch(holding, locator), 'Retest does not read the attribute "maxlength" of a field it typed a secret into: it holds what the field holds, which Retest never writes down (R1).')
    assert.equal(locatorCheck({ matcher: 'toHaveAttribute', name: 'data-value', value: 'x' }).mismatch(holding, locator), 'Retest does not read the attribute "data-value" of a field it typed a secret into: it holds what the field holds, which Retest never writes down (R1).')
    const passwordHolding = one('', { withheld: 'password', holdsFieldValue: true })
    assert.equal(locatorCheck({ matcher: 'toHaveAttribute', name: 'data-shown', value: 'x' }).mismatch(passwordHolding, locator), 'Retest does not read the attribute "data-shown" of a password field: it holds what the field holds, which Retest never writes down (R1).')
    assert.equal(passes({ matcher: 'toHaveCSS', name: 'content', value: 'x', not: true }, holding), false)
    assert.equal(locatorCheck({ matcher: 'toHaveCSS', name: 'content', value: 'x' }).mismatch(holding, locator), 'Retest does not read the CSS content of a field it typed a secret into: it holds what the field holds, which Retest never writes down (R1).')
    assert.equal(passes({ matcher: 'toHaveId', value: 'x', not: true }, passwordHolding), false)
    assert.equal(locatorCheck({ matcher: 'toHaveId', value: 'x' }).mismatch(passwordHolding, locator), 'Retest does not read the id of a password field: it holds what the field holds, which Retest never writes down (R1).')
    assert.equal(locatorCheck({ matcher: 'toHaveId', value: 'x' }).actual(passwordHolding), null)
    assert.equal(locatorCheck({ matcher: 'toHaveClass', value: 'x' }).mismatch(holding, locator), 'Retest does not read the class attribute of a field it typed a secret into: it holds what the field holds, which Retest never writes down (R1).')
    const listed: Observation = { ...two, facts: { withheld: 'secret', holdsFieldValue: true } }
    assert.equal(passes({ matcher: 'toHaveClass', texts: ['a', 'b'], not: true }, listed), false)
    assert.equal(locatorCheck({ matcher: 'toHaveClass', texts: ['a', 'b'] }).mismatch(listed, locator), `Retest does not read the class attributes of ${locator}: one of the matches is a field Retest typed a secret into, and its class attribute holds what the field holds, which Retest never writes down (R1).`)
    // A data- attribute that does not hold the value is read as any attribute is (D190).
    const state = one('', { attribute: 'invalid' })
    assert.equal(passes({ matcher: 'toHaveAttribute', name: 'data-state', value: 'invalid' }, state), true)
  })

  test("R1 (D143): a text check is judged on the text as it is, and its actual and words write a secret field's text as [withheld]", () => {
    const typed = 'NOTE-CANARY-QWER'
    const look: Observation = { ...observationOf(shown(`Note ${typed}`)), textWithheld: { text: 'Note [withheld]', items: ['Note [withheld]'] } }
    assert.equal(passes({ matcher: 'toHaveText', text: `Note ${typed}` }, look), true, 'judged on the text as it is')
    const check = locatorCheck({ matcher: 'toHaveText', text: 'nothing like it' })
    assert.equal(check.passes(look), false)
    assert.equal(check.actual(look), 'Note [withheld]')
    const words = check.mismatch(look, locator)
    assert.ok(words.startsWith(`${locator} has text "Note [withheld]", expected "nothing like it". Compared `), words)
    assert.ok(words.endsWith(' Retest writes [withheld] in place of the text of a field it typed a secret into (R1).'), words)
    const contains = locatorCheck({ matcher: 'toContainText', text: 'nothing like it' }).mismatch(look, locator)
    assert.equal(contains.includes(typed) || !contains.includes('[withheld]'), false, contains)
    const plain = observationOf(shown('Note'))
    assert.equal(check.mismatch(plain, locator).includes('[withheld]'), false)
  })

  test('toHaveClass, toHaveCSS and toHaveId compare whole and exact, or with a RegExp', () => {
    assert.equal(passes({ matcher: 'toHaveClass', value: 'title big' }, one('x', { classes: ['title big'] })), true)
    assert.equal(passes({ matcher: 'toHaveClass', value: 'big' }, one('x', { classes: ['title big'] })), false)
    assert.equal(passes({ matcher: 'toHaveClass', pattern: { pattern: '\\bbig\\b', flags: '' } }, one('x', { classes: ['title big'] })), true)
    const list = { ...observationOf(shown('a', 'b')), facts: { classes: ['item first', 'item'] } }
    assert.equal(passes({ matcher: 'toHaveClass', texts: ['item first', 'item'] }, list), true)
    assert.equal(passes({ matcher: 'toHaveClass', texts: ['item'] }, list), false)
    assert.equal(passes({ matcher: 'toHaveClass', texts: ['item', 'item'], not: true }, list), true)
    assert.equal(passes({ matcher: 'toHaveCSS', name: 'color', value: 'rgb(185, 28, 28)' }, one('x', { css: 'rgb(185, 28, 28)' })), true)
    assert.equal(passes({ matcher: 'toHaveId', value: 'heading' }, one('x', { id: 'heading' })), true)
    assert.equal(passes({ matcher: 'toHaveId', pattern: { pattern: '.', flags: '' }, not: true }, one('x', { id: '' })), true)
    assert.equal(
      locatorCheck({ matcher: 'toHaveCSS', name: 'color', value: 'red' }).mismatch(one('x', { css: 'blue' }), locator),
      `${locator} has CSS color "blue", expected "red". Compared the whole CSS color, exactly.`,
    )
  })

  test('a page that does not read these facts refuses such a check by name, and a native app names why', () => {
    const title = { by: 'testId', value: 'title' } as const
    const refused = lookFactsRefusal({ matcher: 'toBeFocused' }, title, retestChromiumCapabilities)
    assert.deepEqual(refused, {
      class: 'unsupported',
      message: "expect(getByTestId('title')).toBeFocused() runs on the Playwright driver, and this page runs on Retest's own driver. Run the test with RETEST_DRIVER=playwright.",
      details: { matcher: 'toBeFocused', driver: 'retest' },
    })
    assert.equal(isNotSupported(refused ?? { class: 'unsupported', message: '' }), false, 'not the one error of an undeclared capability')
    assert.equal(lookFactsRefusal({ matcher: 'toBeFocused' }, title, { driver: 'playwright', who: 'The Playwright driver on Firefox' }), undefined)
    assert.equal(lookFactsRefusal({ matcher: 'toBeVisible' }, title, retestChromiumCapabilities), undefined, 'a check every look serves')
    assert.equal(
      lookFactsRefusal({ matcher: 'toHaveCSS', name: 'color', value: 'red' }, title, webDriverAgentCapabilities)?.message,
      "expect(getByTestId('title')).toHaveCSS() reads a state of a web page's element, and Retest's iOS simulator driver reads no such state of a native app's elements.",
    )
  })

  test("the facts' text is redacted as a look's text is", () => {
    const redactor = new Redactor()
    redactor.learn('password', 'hunter2')
    const facts = redactor.redactObservation(one('x', { attribute: 'a hunter2', css: 'hunter2', id: 'hunter2', classes: ['hunter2 b'] })).facts
    assert.deepEqual(facts, { attribute: 'a {{password}}', css: '{{password}}', id: '{{password}}', classes: ['{{password}} b'] })
  })
})

describe('C-048, C-049: the matchers send what Retest judges, and refuse what stays out by name', () => {
  test('each option and matcher reaches the check as its record', async () => {
    const { runPage, messages } = inProcessRun(file, () => ({ ok: true, kind: 'observe', observation: observationOf(shown('x')) }))
    await runPage(async ({ page }) => {
      const x = page.getByTestId('x')
      for (const send of [
        () => expect(x).toBeVisible({ visible: false, timeout: 50 }),
        () => expect(x).toHaveText('X', { ignoreCase: true, timeout: 50 }),
        () => expect(x).toContainText(['x'], { timeout: 50 }),
        () => expect(x).toHaveAttribute('href', '/docs', { timeout: 50 }),
        () => expect(x).toHaveAttribute('href', { timeout: 50 }),
        () => expect(x).toBeInViewport({ ratio: 0.5, timeout: 50 }),
        () => expect(x).toHaveClass(['a', /b/], { timeout: 50 }),
        () => expect(page).toHaveURL(new URLPattern({ pathname: '/tasks' }), { timeout: 50 }),
      ]) {
        await send().catch(() => undefined)
      }
    })
    const checks = messages.flatMap((message) => (message.type === 'check' ? [message.check] : []))
    assert.deepEqual(checks.slice(0, 7), [
      { matcher: 'toBeVisible', visible: false },
      { matcher: 'toHaveText', text: 'X', ignoreCase: true },
      { matcher: 'toContainText', texts: ['x'] },
      { matcher: 'toHaveAttribute', name: 'href', value: '/docs' },
      { matcher: 'toHaveAttribute', name: 'href' },
      { matcher: 'toBeInViewport', ratio: 0.5 },
      { matcher: 'toHaveClass', texts: ['a', { pattern: 'b', flags: '' }] },
    ])
    assert.equal(checks[7]?.matcher, 'toHaveURL')
  })

  // A refusal that says to read the fact with page.evaluate() ends with lane D9's sentence that turns raw access on.
  const evaluateRaw = rawAccessHas('page.evaluate()')
  const refusals: [string, (x: unknown) => unknown, string, string][] = [
    [
      'toHaveJSProperty',
      (x) => callLoosely(x, 'toHaveJSProperty', ['checked', true]),
      'unsupported',
      `toHaveJSProperty is not in Retest, since a page's scripts can set any property. Check an attribute with toHaveAttribute(), or read the property with page.evaluate() and check it with toBe(), a check that does not count as a check of the page (R2). ${evaluateRaw}`,
    ],
    [
      'toHaveValues',
      (x) => callLoosely(x, 'toHaveValues', [['red', 'blue']]),
      'unsupported',
      `toHaveValues is not in Retest. Check the first chosen value with toHaveValue(), or read them all with page.evaluate() and check them with toEqual(), a check that does not count as a check of the page (R2). ${evaluateRaw}`,
    ],
    [
      'toContainClass',
      (x) => callLoosely(x, 'toContainClass', ['selected']),
      'unsupported',
      'toContainClass is not in Retest. Use toHaveClass(/(^|\\s)selected(\\s|$)/), which finds one whole class among the others in the class attribute.',
    ],
    ['toHaveRole', (x) => callLoosely(x, 'toHaveRole', ['heading']), 'unsupported', 'toHaveRole is not in Retest. Find the element by its role with getByRole() and check it with toBeVisible().'],
    ['useInnerText', (x) => callLoosely(x, 'toHaveText', ['a', { useInnerText: true }]), 'unsupported', `toHaveText(…, { useInnerText }) is not in Retest, which reads the element's text nodes. Leave it out, or read innerText with page.evaluate() and check it with toBe(), a check that does not count as a check of the page (R2). ${evaluateRaw}`],
    ['indeterminate', (x) => callLoosely(x, 'toBeChecked', [{ indeterminate: true }]), 'unsupported', "toBeChecked({ indeterminate }) is not in Retest. Check aria-checked with toHaveAttribute('aria-checked', 'mixed')."],
    ['pseudo', (x) => callLoosely(x, 'toHaveCSS', ['color', 'red', { pseudo: 'before' }]), 'unsupported', `toHaveCSS(…, { pseudo }) is not in Retest, which reads the element's own style. Read the pseudo-element's style with page.evaluate() and check it with toBe(), a check that does not count as a check of the page (R2). ${evaluateRaw}`],
    ['a ratio past 1', (x) => callLoosely(x, 'toBeInViewport', [{ ratio: 2 }]), 'usage', 'The ratio option of toBeInViewport() must be a number from 0 to 1, received 2.'],
    ['a visible that is not true or false', (x) => callLoosely(x, 'toBeVisible', [{ visible: 'no' }]), 'usage', "The visible option of toBeVisible() must be true or false, received 'no'."],
  ]
  for (const [what, call, failureClass, message] of refusals) {
    test(`${what} fails by name and looks at nothing`, async () => {
      const { runPage, commands } = inProcessRun(file, () => undefined)
      const verdict = await runPage(({ page }) => call(expect(page.getByTestId('x'))))
      assert.equal(verdict.failure?.class, failureClass)
      assert.equal(verdict.failure?.message, message)
      assert.deepEqual(commands, [])
    })
  }

  test('toHaveURL with a function is refused under R6, and looks at nothing', async () => {
    const { runPage, commands } = inProcessRun(file, () => undefined)
    const verdict = await runPage(({ page }) => callLoosely(expect(page), 'toHaveURL', [() => true]))
    assert.equal(verdict.failure?.class, 'usage')
    assert.equal(verdict.failure?.details?.['rule'], 'R6')
    assert.match(verdict.failure?.message ?? '', /^Refused: R6 runner-judges\ntoHaveURL\(\) takes no function\. Only Retest's own process judges the page, on an address it read itself\.\nPass the address as a string, a RegExp or a URLPattern\.$/)
    assert.deepEqual(commands, [])
  })
})

describe('C-050: the value matchers Playwright Test has', () => {
  test('each passes on what it names, negated too, and is written as the test wrote it', async () => {
    const { runPage, events } = inProcessRun(file, () => undefined)
    class Task {
      readonly title: string
      constructor(title: string) {
        this.title = title
      }
    }
    const verdict = await runPage(() => {
      expect(new Task('a')).toStrictEqual(new Task('a'))
      callLoosely(expect({ a: 1 }).not, 'toStrictEqual', [{ a: 1, b: undefined }])
      expect({ a: 1 }).toEqual({ a: 1 })
      expect([{ a: 1 }]).toContainEqual({ a: 1 })
      expect(new Set(['x'])).toContain('x')
      expect({ a: { b: [1, 2] }, c: 3 }).toMatchObject({ a: { b: [1, 2] } })
      expect({ a: { b: [1, 2] } }).toHaveProperty('a.b[1]', 2)
      expect({ a: { b: [1, 2] } }).toHaveProperty(['a', 'b', 0])
      expect({ a: undefined }).toHaveProperty('a')
      expect('abc').toHaveLength(3)
      expect('Saved 3 tasks').toMatch('3 tasks')
      expect(0).toBeFalsy()
      expect('x').toBeTruthy()
      expect(null).toBeNull()
      expect(undefined).toBeUndefined()
      expect(null).toBeDefined()
      expect(Number.NaN).toBeNaN()
      expect(2).toBeGreaterThan(1)
      expect(2).toBeLessThanOrEqual(2)
      expect(10n).toBeGreaterThanOrEqual(10n)
      expect(0.1 + 0.2).toBeCloseTo(0.3, 5)
      expect(Infinity).toBeCloseTo(Infinity)
      expect([]).toBeInstanceOf(Array)
      expect(() => {
        throw new RangeError('out of range')
      }).toThrow(/range/)
      expect(() => undefined).not.toThrow()
      expect(() => {
        throw new Error('closed')
      }).toThrowError(new Error('closed'))
      expect(1).not.toBe(2)
      expect('a').not.toBeNull()
    })
    assert.equal(verdict.status, 'passed', verdict.failure?.message)
    const matchers = events().flatMap((event) => (event.type === 'assertion.passed' ? [event.matcher] : []))
    assert.ok(matchers.includes('not.toStrictEqual'))
    assert.ok(matchers.includes('not.toThrow'))
    assert.ok(matchers.includes('toBeCloseTo'))
  })

  const failures: [string, () => unknown, string][] = [
    ['toStrictEqual on another class', () => callLoosely(expect(new Date(0)), 'toStrictEqual', [{}]), 'Expected {}, received 1970-01-01T00:00:00.000Z.'],
    ['toStrictEqual with a key set to undefined', () => callLoosely(expect({ a: 1, b: undefined }), 'toStrictEqual', [{ a: 1 }]), 'Expected { a: 1 }, received { a: 1, b: undefined }. They differ at b.'],
    ['toHaveLength', () => expect([1]).toHaveLength(2), 'Expected length 2, received 1 on [ 1 ].'],
    ['toBeCloseTo', () => expect(0.1).toBeCloseTo(0.2), 'Expected a number close to 0.2, to 2 decimal places, received 0.1.'],
    ['toThrow on a function that returns', () => expect(() => 1).toThrow(), 'Expected the function to throw an error, and it returned.'],
    ['not.toThrow on a function that throws', () => expect(() => JSON.parse('{')).not.toThrow(SyntaxError), 'Expected the function not to throw an instance of SyntaxError, and it threw'],
    ['not.toBe', () => expect(2).not.toBe(2), 'Expected not 2, received 2. toBe compares with Object.is.'],
    ['toMatchObject', () => expect({ a: 1 }).toMatchObject({ a: 2 }), 'Expected { a: 1 } to match { a: 2 }. They differ at a.'],
  ]
  for (const [what, body, message] of failures) {
    test(`${what} fails as check_failed with what was expected and received`, async () => {
      const verdict = await inProcessRun(file, () => undefined).runPage(body)
      assert.equal(verdict.failure?.class, 'check_failed', what)
      assert.ok((verdict.failure?.message ?? '').startsWith(message), `${what}: ${verdict.failure?.message}`)
    })
  }

  const misuses: [string, () => unknown, string][] = [
    ['toBeGreaterThan on text', () => callLoosely(expect('3').not, 'toBeGreaterThan', [2]), 'toBeGreaterThan compares numbers, received '],
    ['toHaveLength on a number', () => callLoosely(expect(3), 'toHaveLength', [1]), 'toHaveLength reads a length, and 3 has no numeric length.'],
    ['toThrow on a value', () => callLoosely(expect(3), 'toThrow', []), 'toThrow() calls a function, received 3.'],
    ['resolves', () => Reflect.get(expect(3), 'resolves'), 'Refused: R2 must-check\nexpect().resolves is not in Retest: a value matcher checks a value, never a promise.\nAwait the promise first'],
  ]
  for (const [what, body, message] of misuses) {
    test(`${what} is a usage failure`, async () => {
      const verdict = await inProcessRun(file, () => undefined).runPage(body)
      assert.equal(verdict.failure?.class, 'usage', what)
      assert.ok((verdict.failure?.message ?? '').startsWith(message), `${what}: ${verdict.failure?.message}`)
    })
  }

  test('toThrow on a function that returns a promise fails under R2, and the promise ends quietly', async () => {
    const verdict = await inProcessRun(file, () => undefined).runPage(() => callLoosely(expect(async () => Promise.reject(new Error('later'))), 'toThrow', []))
    assert.equal(verdict.failure?.class, 'usage')
    assert.equal(verdict.failure?.details?.['rule'], 'R2')
  })

  test('the asymmetric matchers and expect.not are refused by name, each with what to write instead', async () => {
    const sentences: [string, () => unknown, string][] = [
      ['expect.any', () => callLoosely(expect, 'any', [Number]), "expect.any() is not in Retest. Check the field on its own, such as expect(typeof task.id).toBe('number') or expect(task.due).toBeInstanceOf(Date)."],
      ['expect.anything', () => callLoosely(expect, 'anything', []), 'expect.anything() is not in Retest. Leave the field out of the object you check with toMatchObject(), and check it on its own with toBeDefined() and not.toBeNull().'],
      ['expect.objectContaining', () => callLoosely(expect, 'objectContaining', [{}]), 'expect.objectContaining() is not in Retest. Use toMatchObject(), which checks the keys you name and leaves the others alone.'],
      ['expect.arrayContaining', () => callLoosely(expect, 'arrayContaining', [[]]), 'expect.arrayContaining() is not in Retest. Check each item with toContain() or toContainEqual().'],
      ['expect.stringContaining', () => callLoosely(expect, 'stringContaining', ['a']), 'expect.stringContaining() is not in Retest. Check the text on its own with toContain().'],
      ['expect.stringMatching', () => callLoosely(expect, 'stringMatching', [/a/]), 'expect.stringMatching() is not in Retest. Check the text on its own with toMatch().'],
      ['expect.closeTo', () => callLoosely(expect, 'closeTo', [0.3]), 'expect.closeTo() is not in Retest. Check the number on its own with toBeCloseTo().'],
      ['expect.not', () => Reflect.get(expect, 'not'), 'expect.not is not in Retest. Put .not before the value matcher instead, such as expect(task).not.toMatchObject({ done: true }).'],
    ]
    for (const [name, body, message] of sentences) {
      const verdict = await inProcessRun(file, () => undefined).runPage(body)
      assert.equal(verdict.failure?.class, 'unsupported', name)
      assert.equal(verdict.failure?.message, message, name)
      assert.equal(verdict.failure?.details?.['matcher'], name)
    }
  })

  test('expect.poll keeps its four matchers: the rest and .not are refused by name', async () => {
    const run = inProcessRun(file, () => undefined)
    const verdict = await run.runPage(() => callLoosely(expect.poll(() => 3), 'toBeTruthy', []))
    assert.equal(verdict.failure?.class, 'unsupported')
    assert.equal(verdict.failure?.message, 'expect.poll().toBeTruthy() is not in Retest, which polls with toBe, toEqual, toContain and toMatch. Return what you compare, and poll it with one of them, such as toBe(true).')
    const negated = await inProcessRun(file, () => undefined).runPage(() => Reflect.get(expect.poll(() => 3), 'not'))
    assert.equal(negated.failure?.class, 'unsupported')
  })
})

describe('the image check (toBeLoaded)', () => {
  const image = (state: Partial<Extract<ImageState, { kind: 'image' }>> = {}, visible = true): Observation => ({
    ...observationOf([{ text: '', visible }]),
    facts: { image: { kind: 'image', complete: true, naturalWidth: 640, naturalHeight: 480, asked: true, lazy: false, offscreen: false, width: 320, height: 240, ...state } },
  })
  const loaded = locatorCheck({ matcher: imageLoaded })
  const notLoaded = locatorCheck({ matcher: imageLoaded, not: true })

  test('its look asks for the image, and its name is kept in one place', () => {
    assert.equal(imageLoaded, 'toBeLoaded')
    assert.deepEqual(lookFactsFor({ matcher: imageLoaded }), { image: true })
  })

  test('a loaded and shown image passes; a broken one, or one that asks for nothing, fails, and its negation passes', () => {
    assert.deepEqual([loaded.passes(image()), notLoaded.passes(image())], [true, false])
    assert.equal(loaded.actual(image()), 'loaded, 640 by 480 pixels')
    const broken = image({ naturalWidth: 0, naturalHeight: 0 })
    assert.deepEqual([loaded.passes(broken), notLoaded.passes(broken)], [false, true])
    assert.equal(loaded.mismatch(broken, locator), `${locator} is broken: its picture's request ended with nothing to draw.`)
    const nothing = image({ asked: false, naturalWidth: 0, naturalHeight: 0 })
    assert.deepEqual([loaded.passes(nothing), notLoaded.passes(nothing)], [false, true])
    assert.equal(loaded.mismatch(nothing, locator), `${locator} asks for no picture: it has no source.`)
    assert.equal(notLoaded.mismatch(image(), locator), `${locator} has loaded its picture, 640 by 480 pixels, shown at 320 by 240.`)
  })

  test('one still loading, or loaded but not shown, passes neither way', () => {
    for (const unsure of [image({ complete: false, naturalWidth: 0, naturalHeight: 0 }), image({}, false), image({ width: 0, height: 0 })]) {
      assert.deepEqual([loaded.passes(unsure), notLoaded.passes(unsure)], [false, false])
    }
    assert.equal(loaded.mismatch(image({ complete: false, naturalWidth: 0, naturalHeight: 0 }), locator), `${locator} is still loading its picture.`)
    assert.equal(loaded.mismatch(image({ complete: false, lazy: true, naturalWidth: 0, naturalHeight: 0 }), locator), `${locator} is still loading its picture.`, 'a lazy one in view is on its way')
    assert.equal(loaded.mismatch(image({}, false), locator), `${locator} is not shown, so Retest cannot tell that a person sees its picture.`)
  })

  test('a lazy image the browser has not reached is not loaded, passes neither way, and says to scroll to it (review finding 14)', () => {
    // Chromium and Firefox give a lazy image far below the fold no address until its request starts; WebKit gives it one.
    const notStarted = image({ complete: false, asked: false, lazy: true, offscreen: true, naturalWidth: 0, naturalHeight: 0 })
    const offscreen = image({ complete: false, asked: true, lazy: true, offscreen: true, naturalWidth: 0, naturalHeight: 0 })
    for (const deferred of [notStarted, offscreen]) assert.deepEqual([loaded.passes(deferred), notLoaded.passes(deferred)], [false, false])
    assert.equal(loaded.mismatch(notStarted, locator), `${locator} has not started loading its picture: it loads lazily, once it is near the viewport. Scroll to it first.`)
    assert.equal(notLoaded.mismatch(notStarted, locator), `${locator} has not started loading its picture: it loads lazily, once it is near the viewport. Scroll to it first.`)
    assert.equal(loaded.actual(notStarted), 'not started, lazy')
    assert.equal(loaded.mismatch(offscreen, locator), `${locator} has not loaded its picture: it loads lazily, and it is off screen. Scroll to it first.`)
    assert.equal(loaded.actual(offscreen), 'not loaded, lazy and off screen')
    // An image that asks for nothing is complete on every engine, so it is told apart from one not yet started.
    const nothing = image({ complete: true, asked: false, lazy: true, offscreen: true, naturalWidth: 0, naturalHeight: 0 })
    assert.deepEqual([loaded.passes(nothing), notLoaded.passes(nothing)], [false, true])
  })

  test('an element that is not an image is refused by name, each kind in its own words', () => {
    const other = (what: 'input-image' | 'svg-image' | 'element', background = false, tag = 'div'): Observation => ({ ...observationOf([{ text: '', visible: true }]), facts: { image: { kind: 'other', what, tag, background } } })
    assert.equal(loaded.refused?.(other('input-image', false, 'input'), locator), `${locator} is an <input type="image">, which toBeLoaded does not read. It reads an <img>, or the <img> of a <picture>.`)
    assert.equal(loaded.refused?.(other('svg-image', false, 'image'), locator), `${locator} is an SVG <image>, which toBeLoaded does not read. It reads an <img>, or the <img> of a <picture>.`)
    assert.equal(loaded.refused?.(other('element', true), locator), `${locator} shows its picture as a CSS background image, which toBeLoaded does not read. It reads an <img>, or the <img> of a <picture>.`)
    assert.equal(loaded.refused?.(other('element', false, 'span'), locator), `${locator} is a <span>, not an image. toBeLoaded reads an <img>, or the <img> of a <picture>.`)
    assert.equal(loaded.refused?.(image(), locator), undefined)
    assert.deepEqual([loaded.passes(other('element')), notLoaded.passes(other('element'))], [false, false])
  })

  test('a refused element fails as unsupported on the first look, which is not looked at again', async () => {
    const { runPage, commands } = inProcessRun(file, () => ({ ok: true, kind: 'observe', observation: { ...observationOf(shown('x')), facts: { image: { kind: 'other', what: 'element', tag: 'div', background: true } } } }), {
      timeouts: { assertion: 5000 },
    })
    const verdict = await runPage(({ page }) => expect(page.getByTestId('x')).toBeLoaded())
    assert.equal(verdict.failure?.class, 'unsupported')
    assert.equal(verdict.failure?.message, "getByTestId('x') shows its picture as a CSS background image, which toBeLoaded does not read. It reads an <img>, or the <img> of a <picture>.")
    assert.deepEqual(commands.map((command) => (command.kind === 'observe' ? command.facts : undefined)), [{ image: true }])
  })
})

describe('the alignment check (toBeMisaligned)', () => {
  const at = (left: number, top: number, width = 100, height = 20, shown = true): MeasuredElement => {
    const box = { left, top, right: left + width, bottom: top + height }
    return { shown, box, seen: box, field: false }
  }
  const look = (...targets: { count: number; elements?: MeasuredElement[] }[]): LayoutLook => ({ viewport: { width: 1280, height: 720 }, edge: 1280, documentWidth: 1280, hidesSideways: false, targets })
  const titles = { by: 'testId', value: 'card-title' } as const
  const row = look({ count: 3, elements: [at(0, 100), at(120, 108), at(240, 100)] })
  const straight = look({ count: 3, elements: [at(0, 100), at(120, 101), at(240, 103)] })

  test('its look measures every match, and those of each locator in with, and its name is kept in one place', () => {
    assert.equal(misaligned, 'toBeMisaligned')
    const gamma = { by: 'text', text: 'Gamma' } as const
    assert.deepEqual(layoutRequest({ matcher: misaligned, edge: 'top', with: [gamma] }, titles), { locator: titles, every: true, also: [gamma] })
    assert.deepEqual(layoutRequest({ matcher: misaligned, edge: 'top' }, titles), { locator: titles, every: true })
  })

  test('elements whose line spreads over more than 4 pixels are out of line, and the one that strays is named', () => {
    const check = layoutCheck({ matcher: misaligned, edge: 'top' })
    assert.deepEqual([check.passes(row), check.passes(straight)], [true, false])
    assert.equal(check.actual(row), 'tops spread over 8 pixels at 1280 pixels wide')
    assert.equal(check.expected, 'tops more than 4 pixels apart')
    assert.deepEqual(check.measured(row), { viewport: { width: 1280, height: 720 }, edge: 1280 }, 'the event record keeps its shape')
    const negated = layoutCheck({ matcher: misaligned, edge: 'top', not: true })
    assert.deepEqual([negated.passes(row), negated.passes(straight)], [false, true])
    assert.deepEqual(negated.unmet(row, titles), {
      class: 'check_failed',
      message: "The 3 matches of getByTestId('card-title') are out of line: their tops spread over 8 pixels, and match 2 of getByTestId('card-title') sits 8 pixels below the middle of them at 1280 pixels wide.",
    })
    assert.deepEqual(check.unmet(straight, titles), {
      class: 'check_failed',
      message: "The 3 matches of getByTestId('card-title') line up: their tops lie within 3 pixels of each other at 1280 pixels wide, and only more than 4 pixels apart counts.",
    })
  })

  test('each edge and centre line reads its own side of the box', () => {
    const column = look({ count: 3, elements: [at(100, 0, 200), at(150, 40, 100), at(175, 80, 50)] })
    const judge = (edge: 'left' | 'right' | 'center' | 'middle' | 'bottom'): boolean => layoutCheck({ matcher: misaligned, edge }).passes(column)
    assert.deepEqual([judge('center'), judge('left'), judge('right')], [false, true, true], 'centred items share their centre, not their sides')
    const sized = look({ count: 2, elements: [at(0, 100, 50, 20), at(60, 90, 50, 40)] })
    assert.deepEqual([layoutCheck({ matcher: misaligned, edge: 'middle' }).passes(sized), layoutCheck({ matcher: misaligned, edge: 'bottom' }).passes(sized)], [false, true])
    assert.match(layoutCheck({ matcher: misaligned, edge: 'left' }).unmet(look({ count: 2, elements: [at(0, 0), at(10, 40)] }), titles).message, /sits 5 pixels (right|left) of the middle of them/)
  })

  test('the locators in with are compared beside its own, and named in the sentence', () => {
    const gamma = { by: 'text', text: 'Gamma' } as const
    const check = layoutCheck({ matcher: misaligned, edge: 'top', with: [gamma] })
    const both = look({ count: 1, elements: [at(0, 100)] }, { count: 1, elements: [at(120, 110)] })
    assert.equal(check.passes(both), true)
    assert.match(check.unmet(look({ count: 1, elements: [at(0, 100)] }, { count: 1, elements: [at(120, 100)] }), titles).message, /^getByTestId\('card-title'\) and getByText\('Gamma'\) line up: their tops lie on one line/)
  })

  test('fewer than two, a hidden one, none, too many, or a look that measured none passes neither way', () => {
    const check = layoutCheck({ matcher: misaligned, edge: 'top' })
    const negated = layoutCheck({ matcher: misaligned, edge: 'top', not: true })
    const cases: [LayoutLook, string, string][] = [
      [look({ count: 1, elements: [at(0, 0)] }), 'check_failed', "getByTestId('card-title') matched 1 element, and toBeMisaligned compares at least two. Find several with one locator, or name the others in { with }."],
      [look({ count: 2, elements: [at(0, 0), at(0, 40, 100, 20, false)] }), 'check_failed', "Match 2 of getByTestId('card-title') is not shown, so Retest cannot measure it."],
      [look({ count: 0, elements: [] }), 'not_found', "getByTestId('card-title') matched no element."],
      [look({ count: 51, elements: [] }), 'check_failed', "getByTestId('card-title') matched 51 elements, and toBeMisaligned measures at most 50. Find fewer, such as the items of one row."],
      [look({ count: 2 }), 'check_failed', "Retest's look did not measure each match of getByTestId('card-title')."],
    ]
    for (const [measured, failureClass, message] of cases) {
      assert.deepEqual([check.passes(measured), negated.passes(measured)], [false, false], message)
      assert.deepEqual(check.unmet(measured, titles), { class: failureClass, message })
      // As the other layout matchers do, a negated check names itself as the test wrote it.
      assert.deepEqual(negated.unmet(measured, titles), { class: failureClass, message: message.replace('toBeMisaligned', 'not.toBeMisaligned') })
    }
  })

  test("Retest's own drivers refuse it by name before any look", () => {
    const refused = lookFactsRefusal({ matcher: misaligned, edge: 'top' }, titles, retestChromiumCapabilities)
    assert.equal(refused?.message, "expect(getByTestId('card-title')).toBeMisaligned() runs on the Playwright driver, and this page runs on Retest's own driver. Run the test with RETEST_DRIVER=playwright.")
    assert.equal(lookFactsRefusal({ matcher: imageLoaded }, titles, retestChromiumCapabilities)?.class, 'unsupported')
  })
})
