import type { BrowserCommand, DispatchedCommand, PageNavigation } from '../../src/driver/contract.ts'
import type { Edges, FrameView, InView } from '../../src/driver/playwright/finders-viewport.ts'
import type { Locator } from '../../src/driver/playwright/library.ts'
import type { FilterOptions, Matches, RoleFinderOptions } from '../../src/driver/playwright/locators.ts'
import type { PageSession } from '../../src/driver/playwright/session.ts'
import type { AriaRole } from '../../src/protocol/aria-role.ts'
import type { FinderStep, InnerStep, LocatorDialect, LocatorRecipe, LocatorStep, Matching } from '../../src/protocol/locator.ts'
import type { LookFacts } from '../../src/protocol/look-facts.ts'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { describe, test } from 'node:test'
import { answerOf } from '../../src/driver/answers.ts'
import { actionEngineName, actionPart } from '../../src/driver/playwright/actions-world.ts'
import { Call } from '../../src/driver/playwright/call.ts'
import { measureEngineName, measurePart } from '../../src/driver/playwright/capture-measure.ts'
import { failureFromPlaywright, Refusal } from '../../src/driver/playwright/errors.ts'
import { ChangeCount } from '../../src/driver/playwright/finders-changes.ts'
import {
  answerPart,
  changesPart,
  collectPart,
  lookEngineName,
  lookEngineSource,
  newRequest,
  pinnedAnywherePart,
  pinPart,
  readAnswer,
  visiblePart,
} from '../../src/driver/playwright/finders-engine.ts'
import { dispatchPinned, movedRefusal, pinnedKey } from '../../src/driver/playwright/finders-identity.ts'
import { frameWindow, inViewRatio, within } from '../../src/driver/playwright/finders-viewport.ts'
import { frameScope, readLook, spacedPattern } from '../../src/driver/playwright/finders.ts'
import { guardEngineName, guardPart } from '../../src/driver/playwright/guard.ts'
import { checkJoined, checkSelector, joinedParts, orIn, ownPart, ownPartIn, partEngine } from '../../src/driver/playwright/joined-selector.ts'
import { buildSteps, locateIn } from '../../src/driver/playwright/locators.ts'
import { filesEngineName, filesPart } from '../../src/driver/playwright/page-events-files.ts'
import { maskEngineName, maskPart } from '../../src/driver/playwright/pictures-mask.ts'
import { pageReadingEngineName, pageReadingSelector } from '../../src/driver/playwright/runtime-page-text.ts'
import { selectorPattern, selectorSafeSource } from '../../src/driver/playwright/selector-patterns.ts'
import { testIdSelector } from '../../src/driver/playwright/test-id-selector.ts'
import { frameLocator, locatorProblem, locatorSteps } from '../../src/protocol/locator.ts'
import { JoinedLocator, JoinedPage, parseSelector } from '../support/joined-locators.ts'

// The locator translation followed with no browser: a stand-in with Playwright's finders writes down each call it gets,
// in Playwright's own spelling, so a recipe can be held to the exact Playwright locator it becomes.

type TextOptions = { exact?: boolean }

class Written implements Matches<Written> {
  readonly calls: string

  constructor(calls: string) {
    this.calls = calls
  }

  getByRole(role: AriaRole, options?: RoleFinderOptions): Written {
    return this.#then(`getByRole(${shown(role)}${optionsOf(options)})`)
  }

  getByTestId(testId: string | RegExp): Written {
    return this.#then(`getByTestId(${shown(testId)})`)
  }

  getByText(text: string | RegExp, options?: TextOptions): Written {
    return this.#then(`getByText(${shown(text)}${optionsOf(options)})`)
  }

  getByLabel(text: string | RegExp, options?: TextOptions): Written {
    return this.#then(`getByLabel(${shown(text)}${optionsOf(options)})`)
  }

  getByPlaceholder(text: string | RegExp, options?: TextOptions): Written {
    return this.#then(`getByPlaceholder(${shown(text)}${optionsOf(options)})`)
  }

  getByAltText(text: string | RegExp, options?: TextOptions): Written {
    return this.#then(`getByAltText(${shown(text)}${optionsOf(options)})`)
  }

  getByTitle(text: string | RegExp, options?: TextOptions): Written {
    return this.#then(`getByTitle(${shown(text)}${optionsOf(options)})`)
  }

  locator(selector: string): Written {
    return this.#then(`locator(${shown(selector)})`)
  }

  filter(options: FilterOptions<Written>): Written {
    return this.#then(`filter(${optionsOf(options).slice(2)})`)
  }

  and(locator: Written): Written {
    return this.#then(`and(${locator.calls})`)
  }

  or(locator: Written): Written {
    return this.#then(`or(${locator.calls})`)
  }

  first(): Written {
    return this.#then('first()')
  }

  last(): Written {
    return this.#then('last()')
  }

  nth(index: number): Written {
    return this.#then(`nth(${index})`)
  }

  contentFrame(): Written {
    return this.#then('contentFrame()')
  }

  #then(call: string): Written {
    return new Written(`${this.calls}.${call}`)
  }
}

function shown(value: string | RegExp): string {
  return typeof value === 'string' ? `'${value}'` : String(value)
}

// The options as they were passed, key by key in their order: a locator by its calls, text as `shown` writes it.
function optionsOf(options: object | undefined): string {
  if (options === undefined) return ''
  const parts = Object.entries(options).map(([key, value]: [string, unknown]) => `${key}: ${value instanceof Written ? value.calls : typeof value === 'string' || value instanceof RegExp ? shown(value) : String(value)}`)
  return `, { ${parts.join(', ')} }`
}

const writtenPage = new Written('page')

// A label step under Retest's whole-text rule, as finders.ts writes it.
function wrappedLabel(text: string, exact: string, options: string): string {
  const role = (name: string): string => `page.getByRole('${name}', { name: ${text}${exact} })`
  return `page.getByLabel(${text}${options}).or(page.getByLabel(/(?:)/).and(${role('combobox')}.or(${role('listbox')}).or(${role('textbox')})))`
}

function written(recipe: LocatorRecipe): string {
  return buildSteps(writtenPage, recipe).locator.calls
}

// A string as finders.ts hands it to Playwright, through `spacedPattern`, which its own tests cover.
function spaced(text: string, matching: Matching = {}): string {
  return String(spacedPattern(text, matching))
}

describe('one step of a recipe as a Playwright finder', () => {
  test("a test id goes to Playwright's getByTestId, which matches it whole", () => {
    assert.equal(written({ by: 'testId', value: 'save' }), "page.getByTestId('save')")
  })

  test('a name or text is matched whole and case-sensitive unless the recipe says otherwise (R9)', () => {
    assert.equal(written({ by: 'role', role: 'button', name: 'Save' }), "page.getByRole('button', { name: 'Save', exact: true })")
    assert.equal(written({ by: 'text', text: 'Saved' }), "page.getByText('Saved', { exact: true })")
    assert.equal(written({ by: 'label', text: 'Title' }), wrappedLabel("'Title'", ', exact: true', ', { exact: true }'))
  })

  test("a label is also a select's or a text area's own name, since Playwright's label finder reads the options inside the label", () => {
    assert.equal(written({ by: 'label', text: { pattern: '^Size$', flags: '' } }), wrappedLabel('/^Size$/', '', ''))
    assert.equal(written({ by: 'label', text: 'size', exact: false, ignoreCase: true }), "page.getByLabel('size', { exact: false })")
    assert.equal(written({ by: 'label', text: 'Size', exact: false }), `page.getByLabel(${spaced('Size', { exact: false })})`)
    assert.equal(written({ by: 'label', text: 'Size', dialect: 'playwright' }), "page.getByLabel('Size', { exact: false })")
  })

  test("a placeholder goes as a pattern that reads its spaces as Retest reads text, since Playwright's compares the attribute as written", () => {
    assert.equal(written({ by: 'placeholder', text: '  Search  tasks ' }), `page.getByPlaceholder(${spaced('Search tasks')})`)
    assert.equal(written({ by: 'placeholder', text: 'search', exact: false }), `page.getByPlaceholder(${spaced('search', { exact: false })})`)
    assert.equal(written({ by: 'placeholder', text: 'Search', dialect: 'playwright' }), "page.getByPlaceholder('Search', { exact: false })")
  })

  test('exact: false matches a part and ignoreCase: true any case; together they are Playwright\'s exact: false (R9)', () => {
    assert.equal(written({ by: 'role', role: 'button', name: 'save', exact: false, ignoreCase: true }), "page.getByRole('button', { name: 'save', exact: false })")
    assert.equal(written({ by: 'text', text: 'saved', exact: false, ignoreCase: true }), "page.getByText('saved', { exact: false })")
    assert.equal(written({ by: 'text', text: 'Save', exact: false }), `page.getByText(${spaced('Save', { exact: false })})`)
    assert.equal(written({ by: 'text', text: 'saved', ignoreCase: true }), `page.getByText(${spaced('saved', { ignoreCase: true })})`)
    assert.equal(written({ by: 'role', role: 'button', name: 'save', ignoreCase: true }), `page.getByRole('button', { name: ${spaced('save', { ignoreCase: true })} })`)
  })

  test("under Playwright's own dialect the default is Playwright's", () => {
    assert.equal(written({ by: 'text', text: 'saved', dialect: 'playwright' }), "page.getByText('saved', { exact: false })")
    assert.equal(written({ by: 'text', text: 'Saved', exact: true, dialect: 'playwright' }), "page.getByText('Saved', { exact: true })")
  })

  test('a role with no name asks for the role alone', () => {
    assert.equal(written({ by: 'role', role: 'listitem' }), "page.getByRole('listitem')")
  })

  test('a pattern goes as a regular expression with its own flags, and no exact', () => {
    assert.equal(written({ by: 'role', role: 'button', name: { pattern: '^Save', flags: 'i' } }), "page.getByRole('button', { name: /^Save/i })")
    assert.equal(written({ by: 'text', text: { pattern: '\\d tasks', flags: '' } }), 'page.getByText(/\\d tasks/)')
  })

  test('a CSS selector goes to locator() as it is', () => {
    assert.equal(written({ by: 'css', selector: 'form .save' }), "page.locator('form .save')")
  })
})

describe('a recipe of several steps and picks', () => {
  test('each step looks inside what the step before it kept', () => {
    const recipe: LocatorRecipe = { by: 'text', text: 'Save', within: [{ by: 'testId', value: 'dialog' }] }
    assert.equal(written(recipe), "page.getByTestId('dialog').getByText('Save', { exact: true })")
  })

  test('a pick keeps the first, the last, or the one at an index, counted from the end when negative', () => {
    assert.equal(written({ by: 'css', selector: 'li', pick: 'first' }), "page.locator('li').first()")
    assert.equal(written({ by: 'css', selector: 'li', pick: 'last' }), "page.locator('li').last()")
    assert.equal(written({ by: 'css', selector: 'li', pick: 2 }), "page.locator('li').nth(2)")
    assert.equal(written({ by: 'css', selector: 'li', pick: -2 }), "page.locator('li').nth(-2)")
  })

  test('each step keeps what it matched before its pick, which an empty look reads', () => {
    const { steps } = buildSteps(writtenPage, { by: 'role', role: 'listitem', pick: 1, within: [{ by: 'testId', value: 'tasks', pick: 'last' }] })
    assert.deepEqual(
      steps.map(({ matched, kept, pick }) => ({ matched: matched.calls, kept: kept.calls, pick })),
      [
        { matched: "page.getByTestId('tasks')", kept: "page.getByTestId('tasks').last()", pick: 'last' },
        { matched: "page.getByTestId('tasks').last().getByRole('listitem')", kept: "page.getByTestId('tasks').last().getByRole('listitem').nth(1)", pick: 1 },
      ],
    )
  })
})

describe('the Playwright finders', () => {
  test("getByRole's states go to Playwright as they are, after the name, the description and exact", () => {
    assert.equal(written({ by: 'role', role: 'heading', level: 2 }), "page.getByRole('heading', { level: 2 })")
    assert.equal(written({ by: 'role', role: 'checkbox', checked: false }), "page.getByRole('checkbox', { checked: false })")
    assert.equal(
      written({ by: 'role', role: 'button', name: 'Send', disabled: true, includeHidden: true, pressed: false }),
      "page.getByRole('button', { name: 'Send', exact: true, disabled: true, includeHidden: true, pressed: false })",
    )
    assert.equal(written({ by: 'role', role: 'tab', selected: true, expanded: false }), "page.getByRole('tab', { expanded: false, selected: true })")
  })

  test('a description is matched whole and case-sensitive unless the recipe says otherwise (R9), as a name is', () => {
    assert.equal(written({ by: 'role', role: 'button', description: 'Charges your card' }), "page.getByRole('button', { description: 'Charges your card', exact: true })")
    assert.equal(written({ by: 'role', role: 'button', description: 'charges', exact: false }), `page.getByRole('button', { description: ${spaced('charges', { exact: false })} })`)
    assert.equal(written({ by: 'role', role: 'button', name: { pattern: 'pay', flags: 'i' }, description: 'Charges your card' }), "page.getByRole('button', { name: /pay/i, description: 'Charges your card', exact: true })")
    assert.equal(written({ by: 'role', role: 'button', description: { pattern: 'card$', flags: '' } }), "page.getByRole('button', { description: /card$/ })")
    assert.equal(written({ by: 'role', role: 'button', description: 'charges', dialect: 'playwright' }), "page.getByRole('button', { description: 'charges', exact: false })")
  })

  test('alt text and a title go as a pattern that reads the attribute whole, as a placeholder does, since Playwright compares it as written (R9)', () => {
    assert.equal(written({ by: 'altText', text: ' Company  logo ' }), `page.getByAltText(${spaced('Company logo')})`)
    assert.equal(written({ by: 'altText', text: 'logo', exact: false, ignoreCase: true }), `page.getByAltText(${spaced('logo', { exact: false, ignoreCase: true })})`)
    assert.equal(written({ by: 'altText', text: { pattern: 'mark$', flags: '' } }), 'page.getByAltText(/mark$/)')
    assert.equal(written({ by: 'title', text: 'Close panel' }), `page.getByTitle(${spaced('Close panel')})`)
    assert.equal(written({ by: 'title', text: 'Close', dialect: 'playwright' }), "page.getByTitle('Close', { exact: false })")
  })

  test('XPath goes to locator() after xpath=, so Playwright never reads it as anything else', () => {
    assert.equal(written({ by: 'xpath', selector: '//li' }), "page.locator('xpath=//li')")
    assert.equal(written({ by: 'xpath', selector: '//li', within: [{ by: 'role', role: 'list' }] }), "page.getByRole('list').locator('xpath=//li')")
  })

  test("a filter's text goes as a pattern that reads the whole text, case and all, since Playwright's filter has no exact (R9)", () => {
    const items = { by: 'role', role: 'listitem' } as const
    assert.equal(written({ by: 'filter', hasText: 'Buy milk', within: [items] }), `page.getByRole('listitem').filter({ hasText: ${spaced('Buy milk')} })`)
    assert.equal(written({ by: 'filter', hasText: 'buy MILK', ignoreCase: true, within: [items] }), `page.getByRole('listitem').filter({ hasText: ${spaced('buy MILK', { ignoreCase: true })} })`)
    assert.equal(written({ by: 'filter', hasNotText: 'Milk', within: [items] }), `page.getByRole('listitem').filter({ hasNotText: ${spaced('Milk')} })`)
    assert.equal(written({ by: 'filter', hasText: { pattern: 'milk', flags: 'i' }, within: [items] }), "page.getByRole('listitem').filter({ hasText: /milk/i })")
    assert.equal(written({ by: 'filter', hasText: 'milk', within: [items], dialect: 'playwright' }), "page.getByRole('listitem').filter({ hasText: 'milk' })")
  })

  test("a test id takes a pattern through Playwright's own getByTestId, and another attribute through the selector it builds", () => {
    assert.equal(written({ by: 'testId', value: { pattern: '^task-', flags: 'i' } }), 'page.getByTestId(/^task-/i)')
    assert.equal(written({ by: 'testId', value: 'save', attribute: 'data-test' }), `page.locator('internal:testid=[data-test="save"s]')`)
    assert.equal(written({ by: 'testId', value: { pattern: 'x', flags: '' }, attribute: 'data-cy', within: [{ by: 'role', role: 'list' }] }), "page.getByRole('list').locator('internal:testid=[data-cy=/x/]')")
    // The driver reads the attribute again, whatever made the recipe, as it reads a selector again.
    assert.throws(() => buildSteps(writtenPage, { by: 'testId', value: 'save', attribute: 'data-test"]' }), (error: unknown) => error instanceof Refusal)
  })

  test("a filter's visible is the look engine's own part, chained after what the rest of the filter keeps", () => {
    const items = { by: 'role', role: 'listitem' } as const
    assert.equal(written({ by: 'filter', visible: true, within: [{ by: 'testId', value: 'save' }] }), `page.getByTestId('save').locator('${lookEngineName}=v:1')`)
    assert.equal(
      written({ by: 'filter', hasText: { pattern: 'milk', flags: 'i' }, visible: false, pick: 0, within: [items] }),
      `page.getByRole('listitem').filter({ hasText: /milk/i }).locator('${lookEngineName}=v:0').nth(0)`,
    )
  })

  test('has, hasNot, and and or take their locators from the page, whatever frame the recipe finds in', () => {
    const remove = { by: 'role', role: 'button', name: 'Remove' } as const
    assert.equal(
      written({ by: 'filter', has: [remove], hasNot: [{ by: 'css', selector: 'del' }], within: [{ by: 'role', role: 'listitem' }] }),
      "page.getByRole('listitem').filter({ has: page.getByRole('button', { name: 'Remove', exact: true }), hasNot: page.locator('del') })",
    )
    assert.equal(written({ by: 'and', locator: [{ by: 'title', text: 'Join' }], within: [{ by: 'role', role: 'button' }] }), `page.getByRole('button').and(page.getByTitle(${spaced('Join')}))`)
    const framed = locateIn(writtenPage, { by: 'or', locator: [{ by: 'text', text: 'Empty' }], within: [{ by: 'role', role: 'button' }], frame: [{ by: 'css', selector: 'iframe' }] })
    assert.ok(framed.ok)
    assert.equal(framed.locator.calls, "page.locator('iframe').contentFrame().getByRole('button').or(page.getByText('Empty', { exact: true }))")
  })

  test('a choice made after another chooses from what that one kept, and each step keeps what it chose from', () => {
    const recipe: LocatorRecipe = { by: 'pick', pick: 1, within: [{ by: 'css', selector: 'li', pick: 'first' }] }
    assert.equal(written(recipe), "page.locator('li').first().nth(1)")
    const { steps } = buildSteps(writtenPage, recipe)
    assert.deepEqual(
      steps.map(({ matched, kept }) => [matched.calls, kept.calls]),
      [
        ["page.locator('li')", "page.locator('li').first()"],
        ["page.locator('li').first()", "page.locator('li').first().nth(1)"],
      ],
    )
    assert.equal(written({ by: 'filter', hasText: { pattern: 'milk', flags: 'i' }, pick: 'last', within: [{ by: 'css', selector: 'li', pick: 2 }] }), "page.locator('li').nth(2).filter({ hasText: /milk/i }).last()")
  })
})

describe('a recipe the translation refuses', () => {
  test('one the parent refuses is usage, before any finder is asked', () => {
    const located = locateIn(writtenPage, { by: 'css', selector: '//button' })
    assert.equal(located.ok ? 'built' : located.failure.class, 'usage')
    const exact = locateIn(writtenPage, { by: 'text', text: { pattern: 'Save', flags: '' }, exact: true })
    assert.equal(exact.ok ? 'built' : exact.failure.class, 'usage')
  })

  test("a test's string reaches Playwright only as one CSS or one XPath part, checked again where the selector is built", () => {
    for (const selector of ['_react=Checkout', '*retest-look=n', 'p:has-text("Saved")', 'a>>b', '"Saved"']) {
      assert.throws(() => buildSteps(writtenPage, { by: 'css', selector }), (error: unknown) => error instanceof Refusal, selector)
    }
    assert.throws(() => buildSteps(writtenPage, { by: 'xpath', selector: '//a>>retest-look=n' }), (error: unknown) => error instanceof Refusal)
    assert.throws(() => buildSteps(writtenPage, { by: 'role', role: 'button', within: [{ by: 'css', selector: 'li', pick: 0 }, { by: 'filter', has: [{ by: 'css', selector: '_vue=Cart' }] }] }), (error: unknown) => error instanceof Refusal)
    assert.equal(written({ by: 'css', selector: '[title="a >> b"]' }), "page.locator('[title=\"a >> b\"]')")
  })

  test('a recipe or a held locator that does not start with a finder is usage', () => {
    const filtered = locateIn(writtenPage, { by: 'filter', hasText: 'Milk' })
    assert.equal(filtered.ok ? 'built' : filtered.failure.class, 'usage')
    const held = locateIn(writtenPage, { by: 'and', locator: [{ by: 'pick', pick: 'first' }], within: [{ by: 'role', role: 'button' }] })
    assert.equal(held.ok ? 'built' : held.failure.class, 'usage')
  })
})

describe('a recipe inside frames', () => {
  test("its steps look in the frame its path's last element holds, each frame found inside the one before", () => {
    const located = locateIn(writtenPage, { by: 'text', text: 'Pay', frame: [{ by: 'css', selector: 'iframe#pay' }, { by: 'testId', value: 'card', within: [{ by: 'css', selector: 'form' }] }] })
    assert.ok(located.ok)
    assert.equal(located.locator.calls, "page.locator('iframe#pay').contentFrame().locator('form').getByTestId('card').contentFrame().getByText('Pay', { exact: true })")
  })

  test("a frame's element is found by the recipe's own rules, its dialect included", () => {
    const located = locateIn(writtenPage, { by: 'text', text: 'Pay', dialect: 'playwright', frame: [{ by: 'role', role: 'region', name: 'Payment' }] })
    assert.ok(located.ok)
    assert.equal(located.locator.calls, "page.getByRole('region', { name: 'Payment', exact: false }).contentFrame().getByText('Pay', { exact: false })")
  })
})

// The selector Retest builds for a test id read from the attribute the config names, held to the Playwright
// release package.json pins: its own `escapeForAttributeSelector` writes each value, and its own `parseSelector` reads
// each selector back as one part of its test id engine, naming the attribute and the value Retest was given.
describe('a test id selector for another attribute', () => {
  function playwrightHelper(name: string): (...args: unknown[]) => unknown {
    const required: unknown = createRequire(import.meta.url)('playwright-core/lib/coreBundle')
    const helpers = typeof required === 'object' && required !== null && 'iso' in required ? required.iso : undefined
    const found: unknown = typeof helpers === 'object' && helpers !== null && name in helpers ? Reflect.get(helpers, name) : undefined
    if (typeof found !== 'function') throw new Error(`Playwright's bundle has no ${name} among its isomorphic helpers`)
    return (...args) => Reflect.apply(found, undefined, args)
  }

  const escapeForAttributeSelector = playwrightHelper('escapeForAttributeSelector')

  const values: readonly (string | RegExp)[] = [
    'save',
    'Save task',
    'say "hi"',
    "it's",
    'back\\slash',
    'a >> b',
    'x]y',
    '/* not a comment */',
    'émoji 😀',
    '',
    /^task-\d+$/,
    /save/i,
    /a>>b/,
    /say "hi"/,
    /it's/u,
    /it's "a" >> `b`/v,
    /[\]"]/,
  ]

  // The one part Playwright reads a selector as: its engine and the body after the `=`.
  function onlyPart(selector: string): { readonly name: unknown; readonly body: unknown } {
    const parsed = parseSelector(selector)
    const parts = typeof parsed === 'object' && parsed !== null && 'parts' in parsed && Array.isArray(parsed.parts) ? parsed.parts : []
    assert.equal(parts.length, 1, selector)
    const [part] = parts
    return { name: typeof part === 'object' && part !== null && 'name' in part ? part.name : undefined, body: typeof part === 'object' && part !== null && 'body' in part ? part.body : undefined }
  }

  for (const attribute of ['data-test', 'data-cy', 'data-qa']) {
    test(`writes text as Playwright's own getByTestId would for ${attribute}, and a pattern with no character its splitter reads`, () => {
      for (const value of values) {
        // A pattern is not Playwright's escaping, which leaves one with the u or v flag as it is.
        const writtenValue = typeof value === 'string' ? String(escapeForAttributeSelector(value, true)) : String(selectorPattern(value))
        assert.equal(testIdSelector(attribute, value), `internal:testid=[${attribute}=${writtenValue}]`, String(value))
      }
    })
  }

  test("is read by Playwright's parser as one part of its test id engine, whatever the value holds", () => {
    for (const value of values) {
      const selector = testIdSelector('data-test', value)
      const part = onlyPart(selector)
      assert.equal(part.name, 'internal:testid', selector)
      assert.equal(typeof part.body, 'string', selector)
      assert.ok(String(part.body).startsWith('[data-test='), selector)
    }
  })

  test('matches the whole value, case and all, for text, and a pattern with its own flags', () => {
    assert.equal(testIdSelector('data-test', 'Save'), 'internal:testid=[data-test="Save"s]')
    assert.equal(testIdSelector('data-cy', /^task-/i), 'internal:testid=[data-cy=/^task-/i]')
  })
})

// A pattern reaches Playwright's selector with no character its splitter reads, whatever its
// flags, and a joined selector is held to the steps Retest built.
describe('a pattern written for a selector', () => {
  const splitterCharacters = /(^|[^\\])(\\\\)*(['"`]|>>)/

  function matchesFromStart(pattern: RegExp, sample: string): boolean {
    pattern.lastIndex = 0
    return pattern.test(sample)
  }

  // Text a pattern is matched against: every character the rewrite touches, in every place.
  const samples = ["Ada's task", 'Say "hi"', 'Run `make`', 'a >> b', 'a>>>b', "'", '"', '`', '>>', '>', "it''s", 'x>y', '', 'Done', "Ada's task Done", 'é😀']

  test('holds no quote, double quote, backtick or >> outside an escape, in every mode', () => {
    for (const [source, flags] of [
      ["Ada's task", 'u'],
      ['Say "hi"', 'v'],
      ['Run `make`', 'u'],
      ['a >> b', 'v'],
      ['a>>>b', ''],
      ['[\'"`]', 'v'],
      ['[>>]', 'u'],
      ["^'$", 'iu'],
      ["\\'", ''],
      ['(?<n>>)\\k<n>>', 'u'],
    ] as const) {
      const escaped = selectorSafeSource(source)
      assert.equal(splitterCharacters.test(escaped), false, `${source} -> ${escaped}`)
      const before = new RegExp(source, flags)
      const after = new RegExp(escaped, flags)
      for (const sample of samples) assert.equal(after.test(sample), before.test(sample), `/${source}/${flags} on ${JSON.stringify(sample)}`)
    }
  })

  test('matches what the pattern matched, for every flag set and the characters in every position', () => {
    const pieces = ["'", '"', '`', '>>', '>', 'a', ' ', '\\s', '[\'"]', '[`>]', '\\x27', '^', '$', '(', ')', '|', '.', '*', '?']
    const flagSets = ['', 'i', 'u', 'v', 'iu', 'iv', 's', 'm', 'su', 'imv', 'y', 'd']
    let state = 20261202
    const next = (): number => {
      state = (state * 1103515245 + 12345) % 2147483648
      return state / 2147483648
    }
    let compared = 0
    for (let round = 0; round < 4000; round += 1) {
      let source = ''
      for (let count = 1 + Math.floor(next() * 6); count > 0; count -= 1) source += pieces[Math.floor(next() * pieces.length)] ?? ''
      const flags = flagSets[Math.floor(next() * flagSets.length)] ?? ''
      let before: RegExp
      try {
        before = new RegExp(source, flags)
      } catch {
        continue
      }
      const after = selectorPattern(before)
      assert.equal(splitterCharacters.test(after.source), false, `/${source}/${flags}`)
      assert.equal(after.flags, before.flags)
      // A pattern with nothing to write comes back as the same object, so a sticky one's place is set before each match.
      for (const sample of samples) assert.equal(matchesFromStart(after, sample), matchesFromStart(before, sample), `/${source}/${flags} on ${JSON.stringify(sample)}`)
      compared += 1
    }
    assert.ok(compared > 1000, `${compared} patterns compiled`)
  })

  test('is the same pattern when it holds nothing to write', () => {
    const pattern = /^Saved \d+ tasks$/u
    assert.equal(selectorPattern(pattern), pattern)
  })
})

describe('a joined selector', () => {
  test("is read part by part as Playwright's splitter reads it", () => {
    assert.equal(partEngine('internal:role=listitem'), 'internal:role')
    assert.equal(partEngine('internal:has-text=/Ada\\x27s task/u'), 'internal:has-text')
    assert.equal(partEngine('li.done'), 'css')
    assert.equal(partEngine('[title="a=b"]'), 'css')
    assert.equal(partEngine('//li'), 'xpath')
    assert.equal(partEngine('xpath=/html/body'), 'xpath')
    assert.equal(partEngine('nth=1'), 'nth')
    assert.equal(partEngine('*css=li'), 'css')
    assert.equal(partEngine('"Saved"'), 'text')
  })

  test('passes the steps Retest joined, and refuses one Playwright would read as another number of parts, as its own fault', () => {
    const page = new JoinedPage()
    const items = page.getByRole('listitem')
    checkJoined(page, items, ['internal:role'])
    checkJoined(items, items.filter({ hasText: /Done/ }), ['internal:has-text'])
    // A pattern written as Playwright writes one with the u flag, which Retest does not send: its quote opens a
    // run, and the next step is read inside it.
    const swallowed = new JoinedLocator(`${items._selector} >> internal:has-text=/Ada's task/u`)
    const next = new JoinedLocator(`${swallowed._selector} >> internal:has-text=/^\\s*Done\\s*$/`)
    assert.throws(
      () => checkJoined(swallowed, next, ['internal:has-text']),
      (error: unknown) => {
        assert.ok(error instanceof Refusal)
        const failure = error.failureFor({ command: 'observe', timeoutMs: 1000, inputSent: false })
        assert.equal(failure.class, 'test_error')
        assert.match(failure.message, /^Could not observe: Retest built a selector that Playwright would read as .+, so it sent nothing\. This is a fault of Retest, not of the test or the app\.$/)
        assert.deepEqual(failure.details, { inputSent: false, retestFault: true })
        return true
      },
    )
    assert.throws(() => checkJoined(page, items, ['internal:text']), Refusal)
  })

  test("refuses a part of Retest's own that holds a character Playwright's splitter reads, as Retest's own fault", () => {
    const refusedAsRetestFault = (error: unknown): boolean => {
      assert.ok(error instanceof Refusal)
      const failure = error.failureFor({ command: 'observe', timeoutMs: 1000, inputSent: false })
      assert.equal(failure.class, 'test_error')
      assert.match(failure.message, /^Could not observe: Retest wrote a part of its own selector holding a character Playwright's splitter reads, so it sent nothing\. This is a fault of Retest, not of the test or the app\.$/)
      assert.deepEqual(failure.details, { inputSent: false, retestFault: true })
      return true
    }
    for (const body of ["it's", 'say "hi"', 'run `make`', 'a >> b', 'back\\slash', ' padded', 'padded ']) assert.throws(() => ownPart('retest-look-0', body), refusedAsRetestFault, body)
    assert.throws(() => pinPart("0f3a'2"), refusedAsRetestFault)
    assert.throws(() => ownPart('*retest-look-0', 'm'), Refusal)
    assert.throws(() => ownPart('retest look', 'm'), Refusal)
    assert.equal(ownPart('retest-look-0', 'p:0f3a-2'), 'retest-look-0=p:0f3a-2')
    assert.equal(ownPart('retest-look-0', 'a>b'), 'retest-look-0=a>b')
  })

  test("writes an action read's quote as %27, so a select option's own quote opens nothing, and its engine reads it back", () => {
    const request = { read: 'selection', choices: ["Ada's", 'say "hi"', 'a >> b', '(x)!*~'] } as const
    const part = actionPart(request)
    assert.ok(part.startsWith(`${actionEngineName}=`))
    const body = part.slice(actionEngineName.length + 1)
    assert.equal(/['"`\\()!*~ ]|>>/.test(body), false, body)
    assert.ok(body.includes('%27'), body)
    assert.deepEqual(JSON.parse(decodeURIComponent(body)), request)
    checkSelector(part, [actionEngineName])
  })

  test('refuses a selector sent alone that Playwright would read as other parts', () => {
    checkSelector('retest-files-0=read:1', ['retest-files-0'])
    // A quote in the first part takes the second inside it: Playwright reads one part where two were joined.
    assert.throws(() => checkSelector("retest-files-0=read:'1 >> css=li", ['retest-files-0', 'css']), Refusal)
    assert.throws(() => checkSelector('retest-files-0=read:1 >> li', ['retest-files-0']), Refusal)
  })
})

// The check of joined selectors (joined-selector.ts), held to the parts the driver writes into a selector itself: every
// part of the look engine, the note of password fields in a frame and the note of a secret's field among them.
describe('look engine selector parts', () => {
  const awkward = `Say "hi" >> 'there' \`now\``

  const recipes: readonly LocatorRecipe[] = [
    { by: 'testId', value: 'card' },
    { by: 'text', text: awkward },
    { by: 'role', role: 'textbox', name: awkward },
    { by: 'label', text: { pattern: `^${awkward}$`, flags: 'u' } },
  ]

  const request = newRequest()
  const parts: readonly [string, string][] = [
    ['collect', collectPart(request, 0)],
    ['answer', answerPart(request, 2, { keyed: true, frameHidden: true, frameCheck: true, frameView: true })],
    ['answer with facts', answerPart(request, 1, { facts: { attribute: awkward, css: `--"x">>y`, textContent: true, classes: true, id: true, inputValue: true } })],
    ['visible', visiblePart(true)],
    ['hidden', visiblePart(false)],
    ['pin', pinPart('0f3a-2')],
    ['pinned anywhere', pinnedAnywherePart('0f3a-2')],
    ['changes', changesPart],
  ]

  // The names Playwright's own parser reads, part by part.
  function parsedNames(selector: string): string[] {
    const parsed = parseSelector(selector)
    const read: unknown = typeof parsed === 'object' && parsed !== null && 'parts' in parsed ? parsed.parts : undefined
    if (!Array.isArray(read)) return []
    return read.map((part: unknown) => (typeof part === 'object' && part !== null && 'name' in part ? String(part.name) : ''))
  }

  function selectorOf(value: unknown): string {
    const selector: unknown = typeof value === 'object' && value !== null ? Reflect.get(value, '_selector') : undefined
    if (typeof selector !== 'string') throw new Error('a joined locator carries its selector')
    return selector
  }

  test("every part of the look engine reads back as that one part, after a test's steps and on its own", () => {
    const page = new JoinedPage()
    for (const recipe of recipes) {
      const located = locateIn(page, recipe)
      assert.ok(located.ok, JSON.stringify(recipe))
      const before = joinedParts(located.locator) ?? []
      for (const [name, part] of parts) {
        const joined = located.locator.locator(part)
        assert.doesNotThrow(() => checkJoined(located.locator, joined, [lookEngineName]), `${name} after ${JSON.stringify(recipe)}`)
        const names = parsedNames(selectorOf(joined))
        assert.equal(names.length, before.length + 1, `${name} after ${JSON.stringify(recipe)}: ${names.join(', ')}`)
        assert.equal(names.at(-1), lookEngineName, name)
        assert.equal(partEngine(part), lookEngineName, name)
      }
    }
    for (const [name, part] of parts) {
      const alone = page.locator(part)
      assert.doesNotThrow(() => checkJoined(page, alone, [lookEngineName]), name)
      assert.deepEqual(parsedNames(selectorOf(alone)), [lookEngineName], name)
    }
  })
})

// Whole selectors as the driver joins them.
describe('joined selector fuzzing against Playwright parser', () => {
  const seed = 20261202
  const chains = 3000
  const partsSeed = 20261203
  const partChains = 1000

  let state = seed
  function next(): number {
    state = (state * 1103515245 + 12345) % 2147483648
    return state / 2147483648
  }
  function pick<T>(list: readonly T[]): T {
    const item = list[Math.floor(next() * list.length)]
    if (item === undefined) throw new Error('pick() takes a list with items')
    return item
  }
  const chance = (odds: number): boolean => next() < odds

  const textPieces = ["Ada's", 'task', '"hi"', '`make`', '>>', '>', 'a >> b', 'Done', ' ', '\\', 'é😀', "it's", '"', "'", '`', '[x]', '/', '$']
  const patternPieces = ["'", '"', '`', '>>', '>', 'Ada', ' ', '\\s+', "[\\'\"`]", '[>]', '\\x27', '^', '$', '(a|b)', '.*', '\\d', '/', '\\/']
  const flagSets = ['', 'i', 'u', 'v', 'iu', 'iv', 's', 'm', 'su', 'imv', 'g', 'y', 'd', 'dgimsuy', 'dgimsvy']

  function text(): string {
    let built = ''
    for (let count = 1 + Math.floor(next() * 4); count > 0; count -= 1) built += pick(textPieces)
    return built
  }

  function pattern(): { pattern: string; flags: string } | undefined {
    let source = ''
    for (let count = 1 + Math.floor(next() * 5); count > 0; count -= 1) source += pick(patternPieces)
    const flags = pick(flagSets)
    try {
      new RegExp(source, flags)
    } catch {
      return undefined
    }
    return { pattern: source, flags }
  }

  const textOrPattern = (): string | { pattern: string; flags: string } => (chance(0.5) ? text() : (pattern() ?? text()))

  const cssSelectors = ['li', 'ul > li', '[title="a >> b"]', "[data-x='it\"s']", '.done', '#x', 'li:not(.a)', '[data-q="`"]', 'main li:first-child']
  const xpaths = ['//li', '//li[@title="a >> b"]', '(//li)[2]', "//p[text()=\"it's\"]"]

  function finder(): FinderStep {
    switch (pick(['testId', 'role', 'label', 'text', 'placeholder', 'altText', 'title', 'css', 'xpath'] as const)) {
      case 'testId':
        return { by: 'testId', value: textOrPattern(), ...(chance(0.4) ? { attribute: 'data-test' } : {}) }
      case 'role': {
        const name = chance(0.7) ? textOrPattern() : undefined
        return { by: 'role', role: pick(['listitem', 'button', 'heading'] as const), ...(name === undefined ? {} : { name }), ...(typeof name === 'string' && chance(0.3) ? { exact: false } : {}), ...(chance(0.2) ? { description: text() } : {}), ...(chance(0.2) ? { level: 2 } : {}) }
      }
      case 'css':
        return { by: 'css', selector: pick(cssSelectors) }
      case 'xpath':
        return { by: 'xpath', selector: pick(xpaths) }
      default: {
        const by = pick(['label', 'text', 'placeholder', 'altText', 'title'] as const)
        const value = textOrPattern()
        return { by, text: value, ...(typeof value === 'string' && chance(0.3) ? { exact: false } : {}) }
      }
    }
  }

  function withPick<S extends LocatorStep>(step: S): S {
    return chance(0.25) ? { ...step, pick: pick(['first', 'last', 0, 1, -1] as const) } : step
  }

  function inner(): InnerStep[] {
    const steps: InnerStep[] = [withPick(finder())]
    if (chance(0.3)) steps.push(withPick(finder()))
    if (chance(0.2)) steps.push({ by: 'filter', hasText: textOrPattern() })
    return steps
  }

  function otherStep(): LocatorStep {
    switch (pick(['finder', 'finder', 'pick', 'filter', 'filter', 'and', 'or'] as const)) {
      case 'pick':
        return { by: 'pick', pick: pick(['first', 'last', 0, 2, -1] as const) }
      case 'filter': {
        const step: LocatorStep = { by: 'filter' }
        if (chance(0.5)) step.hasText = textOrPattern()
        if (chance(0.3)) step.hasNotText = textOrPattern()
        if (chance(0.3)) step.has = inner()
        if (chance(0.2)) step.hasNot = inner()
        if (chance(0.25) || Object.keys(step).length === 1) step.visible = chance(0.5)
        return withPick(step)
      }
      case 'and':
        return withPick({ by: 'and', locator: inner() })
      case 'or':
        return withPick({ by: 'or', locator: inner() })
      default:
        return withPick(finder())
    }
  }

  function recipe(): LocatorRecipe {
    const steps: LocatorStep[] = [withPick(finder())]
    for (let count = Math.floor(next() * 4); count > 0; count -= 1) steps.push(otherStep())
    const last = steps.at(-1)
    if (last === undefined) throw new Error('a recipe has a step')
    const withinSteps = steps.slice(0, -1)
    const frames = chance(0.25) ? Array.from({ length: 1 + Math.floor(next() * 2) }, () => withPick(finder())) : []
    const dialect: LocatorDialect | undefined = chance(0.1) ? 'playwright' : undefined
    return { ...last, ...(withinSteps.length === 0 ? {} : { within: withinSteps }), ...(frames.length === 0 ? {} : { frame: frames }), ...(dialect === undefined ? {} : { dialect }) }
  }

  function labelBranch(before: readonly string[]): string {
    const role = [...before, 'internal:role'].join(', ')
    const named = [...before, 'internal:role', `internal:or(${role})`, `internal:or(${role})`].join(', ')
    return `internal:or(${[...before, 'internal:label', `internal:and(${named})`].join(', ')})`
  }

  function meantChain(steps: readonly LocatorStep[], dialect: LocatorDialect | undefined): string[] {
    const parts: string[] = []
    for (const step of steps) parts.push(...meantParts(step, dialect, [...parts]))
    return parts
  }

  function meantParts(step: LocatorStep, dialect: LocatorDialect | undefined, before: readonly string[]): string[] {
    const joinsText = (value: unknown): boolean => value !== undefined && !(dialect === 'playwright' && value === '')
    const held = (steps: readonly InnerStep[]): string => meantChain(steps, dialect).join(', ')
    const own = ((): string[] => {
      switch (step.by) {
        case 'testId':
          return ['internal:testid']
        case 'role':
          return ['internal:role']
        case 'label':
          return dialect === 'playwright' || (typeof step.text === 'string' && step.exact === false) ? ['internal:label'] : ['internal:label', labelBranch(before)]
        case 'text':
          return ['internal:text']
        case 'placeholder':
        case 'altText':
        case 'title':
          return ['internal:attr']
        case 'css':
          return ['css']
        case 'xpath':
          return ['xpath']
        case 'pick':
          return []
        case 'and':
          return [`internal:and(${held(step.locator)})`]
        case 'or':
          return [`internal:or(${held(step.locator)})`]
        case 'filter':
          return [
            ...(joinsText(step.hasText) ? ['internal:has-text'] : []),
            ...(joinsText(step.hasNotText) ? ['internal:has-not-text'] : []),
            ...(step.has === undefined ? [] : [`internal:has(${held(step.has)})`]),
            ...(step.hasNot === undefined ? [] : [`internal:has-not(${held(step.hasNot)})`]),
            ...(step.visible === undefined ? [] : [lookEngineName]),
          ]
      }
    })()
    return [...own, ...(step.pick === undefined ? [] : ['nth'])]
  }

  function meantFrames(built: LocatorRecipe): string[] {
    return (built.frame ?? []).flatMap((frame) => [...meantChain(locatorSteps(frameLocator(frame, built)), built.dialect), 'internal:control'])
  }

  function meant(built: LocatorRecipe): string[] {
    return [...meantFrames(built), ...meantChain(locatorSteps(built), built.dialect)]
  }

  function readParts(parsed: unknown): string[] {
    const parts: unknown = typeof parsed === 'object' && parsed !== null && 'parts' in parsed ? parsed.parts : undefined
    if (!Array.isArray(parts)) return []
    return parts.map((part: unknown) => {
      if (typeof part !== 'object' || part === null || !('name' in part)) return ''
      const body: unknown = 'body' in part ? part.body : undefined
      const nested = typeof body === 'object' && body !== null && !Array.isArray(body) && 'parsed' in body ? body.parsed : undefined
      return nested === undefined ? String(part.name) : `${String(part.name)}(${readParts(nested).join(', ')})`
    })
  }

  function everyStep(steps: readonly LocatorStep[]): LocatorStep[] {
    return steps.flatMap((step) => {
      const nested = step.by === 'filter' ? [...(step.has ?? []), ...(step.hasNot ?? [])] : step.by === 'and' || step.by === 'or' ? step.locator : []
      return [step, ...everyStep(nested)]
    })
  }

  function cssJoined(built: LocatorRecipe): boolean {
    const allChains = [locatorSteps(built), ...everyStep(locatorSteps(built)).flatMap((step) => (step.by === 'filter' ? [step.has ?? [], step.hasNot ?? []] : step.by === 'and' || step.by === 'or' ? [step.locator] : []))]
    return allChains.some((steps) => steps.length > 1 && steps.some((step) => step.by === 'css'))
  }

  function spacedText(built: LocatorRecipe): boolean {
    if (built.dialect === 'playwright') return false
    const steps = everyStep([...(built.frame ?? []).flatMap((frame) => locatorSteps(frameLocator(frame, built))), ...locatorSteps(built)])
    return steps.some((step) => ((step.by === 'placeholder' || step.by === 'altText' || step.by === 'title') && typeof step.text === 'string') || (step.by === 'filter' && (typeof step.hasText === 'string' || typeof step.hasNotText === 'string')))
  }

  test(`every chain Retest joins is read by Playwright 1.65.1 as exactly the steps Retest built (${chains} chains, seed ${seed})`, (t) => {
    state = seed
    const page = new JoinedPage()
    const wrong: string[] = []
    let built = 0
    let refused = 0
    let withPattern = 0
    let withCss = 0
    let withSpaced = 0
    for (let index = 0; index < chains; index += 1) {
      const chain = recipe()
      if (locatorProblem(chain) !== undefined) {
        refused += 1
        continue
      }
      if (JSON.stringify(chain).includes('"pattern"')) withPattern += 1
      if (cssJoined(chain)) withCss += 1
      if (spacedText(chain)) withSpaced += 1
      let selector: string
      try {
        const located = locateIn(page, chain)
        if (!located.ok) throw new Error(located.failure.message)
        selector = located.locator._selector
      } catch (error) {
        const said = error instanceof Refusal ? error.failureFor({ command: 'observe', timeoutMs: 0, inputSent: false }).message : error instanceof Error ? error.message : String(error)
        wrong.push(`${JSON.stringify(chain)}: the driver refused it: ${said}`)
        continue
      }
      built += 1
      let names: string[]
      try {
        names = readParts(parseSelector(selector))
      } catch (error) {
        wrong.push(`${selector}: Playwright cannot parse it: ${error instanceof Error ? error.message : String(error)}`)
        continue
      }
      const expected = meant(chain)
      if (JSON.stringify(names) !== JSON.stringify(expected)) wrong.push(`${selector}: Playwright reads ${names.join(', ')}; Retest built ${expected.join(', ')}`)
    }
    t.diagnostic(`${chains} chains: ${built} built and read, ${withPattern} with a pattern, ${withSpaced} with text Retest makes a pattern of, ${withCss} with a CSS step joined to others, ${refused} refused by the recipe's own check`)
    assert.deepEqual(wrong.slice(0, 10), [])
    assert.ok(built > chains / 2, `too few chains built: ${built}`)
    assert.ok(withPattern > chains / 4, `too few chains with a pattern: ${withPattern}`)
    assert.ok(withSpaced > chains / 4, `too few chains with text Retest makes a pattern of: ${withSpaced}`)
    assert.ok(withCss > chains / 10, `too few chains with a CSS step joined to others: ${withCss}`)
  })

  type OwnPart = { readonly name: string; readonly engine: string; readonly part: string; readonly sent: unknown; readonly read: (body: string) => unknown }

  const fromBase64 = (body: string): unknown => JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))
  const fromPercent = (body: string): unknown => JSON.parse(decodeURIComponent(body))
  const asWritten = (body: string): unknown => body

  function commandOf(body: string): unknown {
    const value = fromBase64(body)
    return typeof value === 'object' && value !== null && 'command' in value ? value.command : undefined
  }

  function factsOf(body: string): unknown {
    const [kind, request, groups, letters, facts] = body.split(':')
    return { head: [kind, request, groups, letters].join(':'), facts: facts === undefined ? undefined : fromBase64(facts) }
  }

  function ownParts(): OwnPart[] {
    const request = `r${Math.floor(next() * 1000)}`
    const key = `${Math.floor(next() * 4096).toString(16)}-${Math.floor(next() * 50)}`
    const facts: LookFacts = { attribute: text(), css: text() }
    const choices = [text(), text()]
    const queries = [{ text: text(), ignoreCase: chance(0.5) }, { text: text(), ignoreCase: false }]
    const command = { op: 'arm', action: 'fill', origins: [text()], texts: 2 }
    const measureId = text()
    const measured = { op: 'measure', targets: [text()], words: true, limit: 5 }
    const mask = { id: text(), op: 'mark' }
    const asked = 1 + Math.floor(next() * 99)
    const isShown = chance(0.5)
    const multiple = chance(0.5)
    return [
      { name: 'collectPart', engine: lookEngineName, part: collectPart(request, 1), sent: `c:${request}:1`, read: asWritten },
      { name: 'answerPart', engine: lookEngineName, part: answerPart(request, 2, { keyed: true, frameView: true, facts }), sent: { head: `a:${request}:2:kv`, facts }, read: factsOf },
      { name: 'visiblePart', engine: lookEngineName, part: visiblePart(isShown), sent: `v:${isShown ? 1 : 0}`, read: asWritten },
      { name: 'pinPart', engine: lookEngineName, part: pinPart(key), sent: `p:${key}`, read: asWritten },
      { name: 'pinnedAnywherePart', engine: lookEngineName, part: pinnedAnywherePart(key), sent: `q:${key}`, read: asWritten },
      { name: 'changesPart', engine: lookEngineName, part: changesPart, sent: 'n', read: asWritten },
      { name: 'actionPart select', engine: actionEngineName, part: actionPart({ read: 'select', choices, multiple, runs: true }), sent: { read: 'select', choices, multiple, runs: true }, read: fromPercent },
      { name: 'actionPart selection', engine: actionEngineName, part: actionPart({ read: 'selection', choices }), sent: { read: 'selection', choices }, read: fromPercent },
      { name: 'actionPart label', engine: actionEngineName, part: actionPart({ find: 'label' }), sent: { find: 'label' }, read: fromPercent },
      { name: 'measurePart', engine: measureEngineName, part: measurePart(measureId, measured), sent: { id: measureId, ...measured }, read: fromBase64 },
      { name: 'guardPart', engine: guardEngineName, part: guardPart(command), sent: command, read: commandOf },
      { name: 'maskPart', engine: maskEngineName, part: maskPart(mask), sent: mask, read: fromBase64 },
      { name: 'pageReadingSelector', engine: pageReadingEngineName, part: pageReadingSelector(queries), sent: { queries }, read: fromPercent },
      { name: 'filesPart', engine: filesEngineName, part: filesPart('read', asked), sent: `read:${asked}`, read: asWritten },
    ]
  }

  function lastBody(selector: string): unknown {
    const parsed = parseSelector(selector)
    const parts: unknown = typeof parsed === 'object' && parsed !== null && 'parts' in parsed ? parsed.parts : undefined
    const last: unknown = Array.isArray(parts) ? parts.at(-1) : undefined
    return typeof last === 'object' && last !== null && 'body' in last ? last.body : undefined
  }

  test(`every part Retest writes of its own is read by Playwright 1.65.1 after every chain as that one part, its body whole (${partChains} chains, seed ${partsSeed})`, (t) => {
    state = partsSeed
    const page = new JoinedPage()
    const wrong: string[] = []
    let joins = 0
    for (let index = 0; index < partChains; index += 1) {
      const chain = recipe()
      if (locatorProblem(chain) !== undefined) continue
      const located = locateIn(page, chain)
      const framed = frameScope(page, chain)
      if (!located.ok) {
        wrong.push(`${JSON.stringify(chain)}: the driver did not build it`)
        continue
      }
      for (const own of ownParts()) {
        const body = own.part.slice(own.engine.length + 1)
        const holds = (selector: string, names: readonly string[], where: string): void => {
          const read = readParts(parseSelector(selector))
          if (JSON.stringify(read) !== JSON.stringify(names)) wrong.push(`${own.name} ${where}: Playwright reads ${read.join(', ')}; Retest built ${names.join(', ')}`)
          else if (lastBody(selector) !== body && names.at(-1) === own.engine) wrong.push(`${own.name} ${where}: Playwright reads the body ${String(lastBody(selector))}; Retest wrote ${body}`)
        }
        try {
          if (JSON.stringify(own.read(body)) !== JSON.stringify(own.sent)) wrong.push(`${own.name}: its body gives back ${JSON.stringify(own.read(body))}, not ${JSON.stringify(own.sent)}`)
          checkSelector(own.part, [own.engine])
          holds(own.part, [own.engine], 'alone')
          holds(ownPartIn(located.locator, own.engine, own.part)._selector, [...meant(chain), own.engine], `after ${JSON.stringify(chain)}`)
          holds(ownPartIn(framed, own.engine, own.part)._selector, [...meantFrames(chain), own.engine], `in the document of ${JSON.stringify(chain)}`)
          const joined = orIn(ownPartIn(page, own.engine, own.part), ownPartIn(located.locator, own.engine, own.part))._selector
          holds(joined, [own.engine, `internal:or(${[...meant(chain), own.engine].join(', ')})`], `or after ${JSON.stringify(chain)}`)
          joins += 4
        } catch (error) {
          const said = error instanceof Refusal ? error.failureFor({ command: 'observe', timeoutMs: 0, inputSent: false }).message : error instanceof Error ? error.message : String(error)
          wrong.push(`${own.name} after ${JSON.stringify(chain)}: the driver refused it: ${said}`)
        }
      }
    }
    assert.deepEqual(wrong.slice(0, 10), [])
    t.diagnostic(`${partChains} chains: ${joins} joins of Retest's own parts read back`)
    assert.ok(joins > partChains * 17 * 2, `too few joins: ${joins}`)
  })
})

// The parts of the Playwright driver's looks that need no browser: the look engine's source and the selectors that
// reach it, how its answer is read, the page's change count, and how a pinned command holds its own locator alone.
describe('the look engine', () => {
  test('its source is one expression that gives Playwright an engine, and runs nothing of the page as it is made', () => {
    const made: unknown = new Function(`return ${lookEngineSource}`)()
    assert.ok(typeof made === 'object' && made !== null && 'queryAll' in made && typeof made.queryAll === 'function')
  })

  test("its selectors name it, and carry only Retest's own request names and keys", () => {
    // The name is made once per process, so no test's string and no page can guess it.
    assert.match(lookEngineName, /^retest-look-[0-9a-f]{16}$/)
    assert.equal(collectPart('r7', 2), `${lookEngineName}=c:r7:2`)
    assert.equal(answerPart('r7', 3), `${lookEngineName}=a:r7:3:`)
    assert.equal(answerPart('r7', 1, { keyed: true, frameHidden: true, frameCheck: true }), `${lookEngineName}=a:r7:1:khf`)
    assert.equal(pinPart('k1x-4'), `${lookEngineName}=p:k1x-4`)
    assert.equal(changesPart, `${lookEngineName}=n`)
    assert.equal(visiblePart(true), `${lookEngineName}=v:1`)
    assert.equal(visiblePart(false), `${lookEngineName}=v:0`)
  })
})

describe("the engine's answer", () => {
  const page = { href: 'http://127.0.0.1:4173/tasks?token=1', hrefLength: 36, title: 'Tasks', titleLength: 5, document: 'abc', changes: 3 }
  const read = { count: 1, items: [{ text: 'Save', visible: true }], single: { visible: true, text: 'Save', value: null, checked: null, enabled: true } }

  test('is read with every group it was asked for', () => {
    assert.deepEqual(readAnswer(JSON.stringify({ reads: [read], page }), 1), { reads: [read], page })
  })

  test('that is not the engine answering is refused, never read in part', () => {
    assert.throws(() => readAnswer(null, 1), /no text/)
    assert.throws(() => readAnswer('not json', 1), /not JSON/)
    assert.throws(() => readAnswer(JSON.stringify({ reads: [read], page }), 2), /1 reads for 2 groups/)
    assert.throws(() => readAnswer(JSON.stringify({ reads: [{ ...read, extra: true }], page }), 1), /cannot read/)
  })
})

describe("a placeholder by Retest's rule on spaces", () => {
  test('matches whole and case-sensitive with its ends trimmed and each run of whitespace read as one space', () => {
    const pattern = spacedPattern('Search everything', {})
    for (const sample of ['Search everything', '  Search   everything ', 'Search\teverything', 'Sea\u00adrch \u200b everything\u200b']) assert.ok(pattern.test(sample), sample)
    for (const sample of ['search everything', 'Search everything now', 'Search']) assert.ok(!pattern.test(sample), sample)
  })

  test('matches a part with exact: false, any case with ignoreCase: true, and reads every character of the text as itself', () => {
    assert.ok(spacedPattern('Search', { exact: false }).test('Search  tasks'))
    assert.ok(!spacedPattern('SEARCH', { exact: false }).test('Search  tasks'))
    assert.ok(spacedPattern('SEARCH', { exact: false, ignoreCase: true }).test('Search  tasks'))
    assert.ok(spacedPattern('search  EVERYTHING', { ignoreCase: true }).test(' Search everything'))
    assert.ok(spacedPattern('a.b (c)', {}).test('a.b (c)'))
    assert.ok(!spacedPattern('a.b', {}).test('axb'))
    assert.ok(spacedPattern('Data\u200bbase', { exact: false }).test('Data\u00adbase admin'))
  })
})

describe("the page's change count", () => {
  test('starts from the first document a look reads, and adds what each later read of it counted', () => {
    const count = new ChangeCount()
    assert.equal(count.note({ document: 'a', changes: 4 }), 0)
    assert.equal(count.note({ document: 'a', changes: 6 }), 2)
    assert.equal(count.note({ document: 'a', changes: 6 }), 2)
  })

  test('counts a new document as one change and then its own, and never goes down', () => {
    const count = new ChangeCount()
    count.note({ document: 'a', changes: 4 })
    assert.equal(count.note({ document: 'b', changes: 2 }), 3)
    assert.equal(count.note({ document: 'b', changes: 1 }), 3)
    assert.equal(count.total, 3)
  })
})

describe('a pinned command', () => {
  const sent: DispatchedCommand = { result: { ok: true, kind: 'click' }, input: 'sent' }
  const save: LocatorRecipe = { by: 'role', role: 'button', name: 'Delete', pick: 1 }

  test('holds its own locator to the key, a copy of it included, and no other locator', async () => {
    const command: Extract<BrowserCommand, { kind: 'dragTo' }> = { kind: 'dragTo', locator: save, target: { by: 'testId', value: 'bin' } }
    const seen: (string | undefined)[] = []
    await dispatchPinned(command, 'k-2', async () => {
      seen.push(pinnedKey(save), pinnedKey({ ...save }), pinnedKey(command.target))
      return sent
    })
    assert.deepEqual(seen, ['k-2', 'k-2', undefined])
    assert.equal(pinnedKey(save), undefined, 'outside the command nothing is pinned')
  })

  test('that names no element is refused as usage and sends nothing', async () => {
    let dispatched = false
    const answered = await dispatchPinned({ kind: 'press', key: 'Enter' }, 'k-1', async () => {
      dispatched = true
      return sent
    })
    assert.equal(dispatched, false)
    assert.equal(answered.input, 'not_sent')
    assert.equal(answered.result.ok ? 'passed' : answered.result.failure.class, 'usage')
  })
})

describe('a pinned element the page moved or replaced', () => {
  const attempt = { command: "check getByTestId('agree')", timeoutMs: 5000 }

  test('before any input is a refusal the runner may look again after, as nothing went', () => {
    const failure = failureFromPlaywright(movedRefusal(), { ...attempt, inputSent: false })
    assert.deepEqual([failure.class, failure.details], ['not_actionable', { refused: 'moved', inputSent: false }])
  })

  test('after its input went is an unknown outcome, never the app failing, as every answer after input that cannot tell is', () => {
    const failure = failureFromPlaywright(movedRefusal(), { ...attempt, inputSent: true })
    assert.deepEqual(failure, {
      class: 'outcome_unknown',
      message: "Retest began to check getByTestId('agree'), then its locator found another element than the one Retest acted on, which the page moved or replaced, so Retest cannot tell whether that took effect.",
      details: { refused: 'moved', inputSent: true },
    })
    assert.deepEqual(answerOf({ kind: 'check', locator: { by: 'testId', value: 'agree' } }, { ok: false, failure }, { stopped: false }), { answer: 'may_have_arrived', input: 'unknown' })
  })
})

describe('a look the main frame commits during', () => {
  const answer = (href: string): string => JSON.stringify({
    reads: [{ count: 1, items: [{ text: 'Saved', visible: true }], single: { visible: true, text: 'Saved', value: null, checked: null, enabled: true } }],
    page: { href, hrefLength: href.length, title: 'Tasks', titleLength: 5, document: href, changes: 0 },
  })

  type FakeLocator = { locator(): FakeLocator; or(): FakeLocator; textContent(): Promise<string>; frames(): FakeLocator[] }

  function committingPage(hold: () => void): { session: PageSession; locator: Locator } {
    const listeners = new Set<(navigation: PageNavigation) => void>()
    let looks = 0
    const fake: FakeLocator = {
      locator: () => fake,
      or: () => fake,
      // A page of one frame, whose look notes its own password fields (R1).
      frames: () => [fake],
      textContent: async (): Promise<string> => {
        looks += 1
        if (looks > 1) return answer('http://127.0.0.1:4173/new')
        for (const listener of listeners) listener({ url: 'http://127.0.0.1:4173/new', title: Promise.resolve('Tasks'), cause: 'page', document: 'new' })
        hold()
        return answer('http://127.0.0.1:4173/old')
      },
    }
    const navigation = {
      opening: () => undefined,
      onNavigation: (listener: (navigation: PageNavigation) => void) => {
        listeners.add(listener)
        return () => void listeners.delete(listener)
      },
    }
    // Only what a look of a page outside frames reaches is made; Playwright's own types hold much more.
    const session = { engine: 'chromium', page: fake, navigation, lost: () => undefined } as unknown as PageSession
    return { session, locator: fake as unknown as Locator }
  }

  test('is never returned once the time is up: it fails as a look a navigation held, and reads nothing', async () => {
    const call = new Call({ timeoutMs: 30 })
    // The look answers on its deadline: held without letting a timer run, so the answer comes before the time's own end.
    const { session, locator } = committingPage(() => {
      while (!call.deadline.reached) continue
    })
    const read = await readLook(session, { locator, steps: [] }, { by: 'testId', value: 'status' }, call)
    assert.equal(read.ok, false, 'the look read during the commit is not returned')
    assert.deepEqual(read.ok ? undefined : [read.failure.class, read.failure.details], ['timeout', { check: 'navigation', url: 'http://127.0.0.1:4173/new', waitedMs: 30 }])
    assert.match(read.ok ? '' : read.failure.message, /the page was still opening http:\/\/127\.0\.0\.1:4173\/new, so Retest read nothing/)
  })

  test('is read again while time is left, in the document that committed', async () => {
    const call = new Call({ timeoutMs: 5000 })
    const { session, locator } = committingPage(() => undefined)
    const read = await readLook(session, { locator, steps: [] }, { by: 'testId', value: 'status' }, call)
    assert.ok(read.ok, JSON.stringify(read))
    assert.equal(read.look.page.url, 'http://127.0.0.1:4173/new')
  })
})

// `toBeInViewport`: what a person could see of an element is its own document's part, cut by
// every frame on the way up to the top page's viewport. The parts are read in the browser; these are the sums.
describe('what a person could see of an element in frames', () => {
  const edges = (left: number, top: number, right: number, bottom: number): Edges => ({ left, top, right, bottom })

  function inFrame(top: number, height: number, viewport = 300): InView {
    const box = edges(0, top, 100, top + height)
    return { box, shown: within(box, edges(0, 0, viewport, viewport)) }
  }

  function frameAt(y: number, height: number, parentViewport: number): FrameView {
    return { x: 0, y, shown: within(edges(0, y, 300, y + height), edges(0, 0, 1280, parentViewport)) }
  }

  test('outside any frame, the part its document shows', () => {
    assert.equal(inViewRatio({ box: edges(0, 0, 10, 10), shown: edges(0, 5, 10, 10) }, undefined), 0.5)
    assert.equal(inViewRatio(null, undefined), 0)
  })

  test('a frame below the fold shows none of a button its own viewport shows whole', () => {
    const window = frameWindow([frameAt(2220, 100, 720)])
    assert.equal(inViewRatio(inFrame(0, 40), undefined), 1)
    assert.equal(inViewRatio(inFrame(0, 40), window), 0)
  })

  test('a frame cut by the fold shows what is above it, none of what is below it, and part of what crosses it', () => {
    const window = frameWindow([frameAt(620, 300, 720)])
    assert.deepEqual(window, edges(0, 0, 300, 100))
    assert.equal(inViewRatio(inFrame(10, 40), window), 1)
    assert.equal(inViewRatio(inFrame(200, 40), window), 0)
    assert.equal(inViewRatio(inFrame(90, 40), window), 0.25)
  })

  test('a frame inside a frame is cut by the outer frame as well as by the page', () => {
    const window = frameWindow([frameAt(0, 400, 720), frameAt(300, 300, 400)])
    assert.deepEqual(window, edges(0, 0, 300, 100))
    assert.equal(inViewRatio(inFrame(20, 40), window), 1)
    assert.equal(inViewRatio(inFrame(200, 40), window), 0)
  })

  test('a frame scrolled out of its parent shows nothing, however its own document lies', () => {
    const outOfView = frameWindow([{ x: 0, y: -500, shown: within(edges(0, -500, 300, -200), edges(0, 0, 1280, 720)) }])
    assert.equal(inViewRatio(inFrame(0, 40), outOfView), 0)
  })

  test('an element of no size shows all of itself inside the window and none outside it', () => {
    const window = frameWindow([frameAt(620, 300, 720)])
    assert.equal(inViewRatio(inFrame(50, 0), window), 1)
    assert.equal(inViewRatio(inFrame(150, 0), window), 0)
  })

  test('a frame beside the viewport cuts sideways too', () => {
    const view: FrameView = { x: 1200, y: 0, shown: within(edges(1200, 0, 1500, 300), edges(0, 0, 1280, 720)) }
    const window = frameWindow([view])
    assert.deepEqual(window, edges(0, 0, 80, 300))
    assert.equal(inViewRatio({ box: edges(40, 0, 120, 40), shown: edges(40, 0, 120, 40) }, window), 0.5)
  })
})
