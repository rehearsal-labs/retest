import type { AriaRole } from '../../src/protocol/aria-role.ts'
import type { LocatorRecipe } from '../../src/protocol/locator.ts'
import type { FilterOptions, Matches, RoleFinderOptions } from '../../src/driver/playwright/locators.ts'
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { Refusal } from '../../src/driver/playwright/errors.ts'
import { lookEngineName } from '../../src/driver/playwright/finders-engine.ts'
import { buildSteps, locateIn } from '../../src/driver/playwright/locators.ts'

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

const page = new Written('page')

// A label step under Retest's whole-text rule, as finders.ts writes it.
function wrappedLabel(text: string, exact: string, options: string): string {
  const role = (name: string): string => `page.getByRole('${name}', { name: ${text}${exact} })`
  return `page.getByLabel(${text}${options}).or(page.getByLabel(/(?:)/).and(${role('combobox')}.or(${role('listbox')}).or(${role('textbox')})))`
}

function written(recipe: LocatorRecipe): string {
  return buildSteps(page, recipe).locator.calls
}

describe('one step of a recipe as a Playwright finder', () => {
  test("a test id goes to Playwright's getByTestId, which matches it whole", () => {
    assert.equal(written({ by: 'testId', value: 'save' }), "page.getByTestId('save')")
  })

  test('a name or text is matched whole and case-sensitive unless the recipe says otherwise (R9)', () => {
    assert.equal(written({ by: 'role', role: 'button', name: 'Save' }), "page.getByRole('button', { name: 'Save', exact: true })")
    assert.equal(written({ by: 'text', text: 'Saved' }), "page.getByText('Saved', { exact: true })")
    assert.equal(written({ by: 'label', text: 'Title' }), wrappedLabel("'Title'", ", exact: true", ", { exact: true }"))
  })

  test("a label is also a select's or a text area's own name, since Playwright's label finder reads the options inside the label", () => {
    assert.equal(written({ by: 'label', text: { pattern: '^Size$', flags: '' } }), wrappedLabel('/^Size$/', '', ''))
    assert.equal(written({ by: 'label', text: 'size', exact: false }), "page.getByLabel('size', { exact: false })")
    assert.equal(written({ by: 'label', text: 'Size', dialect: 'playwright' }), "page.getByLabel('Size', { exact: false })")
  })

  test("a placeholder goes as a pattern that reads its spaces as Retest reads text, since Playwright's compares the attribute as written", () => {
    assert.equal(written({ by: 'placeholder', text: '  Search  tasks ' }), 'page.getByPlaceholder(/^\\s*Search\\s+tasks\\s*$/)')
    assert.equal(written({ by: 'placeholder', text: 'search', exact: false }), 'page.getByPlaceholder(/search/i)')
    assert.equal(written({ by: 'placeholder', text: 'Search', dialect: 'playwright' }), "page.getByPlaceholder('Search', { exact: false })")
  })

  test('exact: false is a case-insensitive match on any part, as Playwright matches by default', () => {
    assert.equal(written({ by: 'role', role: 'button', name: 'save', exact: false }), "page.getByRole('button', { name: 'save', exact: false })")
    assert.equal(written({ by: 'text', text: 'saved', exact: false }), "page.getByText('saved', { exact: false })")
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
    const { steps } = buildSteps(page, { by: 'role', role: 'listitem', pick: 1, within: [{ by: 'testId', value: 'tasks', pick: 'last' }] })
    assert.deepEqual(
      steps.map(({ matched, kept, pick }) => ({ matched: matched.calls, kept: kept.calls, pick })),
      [
        { matched: "page.getByTestId('tasks')", kept: "page.getByTestId('tasks').last()", pick: 'last' },
        { matched: "page.getByTestId('tasks').last().getByRole('listitem')", kept: "page.getByTestId('tasks').last().getByRole('listitem').nth(1)", pick: 1 },
      ],
    )
  })
})

describe('the finders of phase D (lane D1)', () => {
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
    assert.equal(written({ by: 'role', role: 'button', description: 'charges', exact: false }), "page.getByRole('button', { description: 'charges', exact: false })")
    assert.equal(written({ by: 'role', role: 'button', name: { pattern: 'pay', flags: 'i' }, description: 'Charges your card' }), "page.getByRole('button', { name: /pay/i, description: 'Charges your card', exact: true })")
    assert.equal(written({ by: 'role', role: 'button', description: { pattern: 'card$', flags: '' } }), "page.getByRole('button', { description: /card$/ })")
    assert.equal(written({ by: 'role', role: 'button', description: 'charges', dialect: 'playwright' }), "page.getByRole('button', { description: 'charges', exact: false })")
  })

  test('alt text and a title go as a pattern that reads the attribute whole, as a placeholder does, since Playwright compares it as written (R9)', () => {
    assert.equal(written({ by: 'altText', text: ' Company  logo ' }), 'page.getByAltText(/^\\s*Company\\s+logo\\s*$/)')
    assert.equal(written({ by: 'altText', text: 'logo', exact: false }), 'page.getByAltText(/logo/i)')
    assert.equal(written({ by: 'altText', text: { pattern: 'mark$', flags: '' } }), 'page.getByAltText(/mark$/)')
    assert.equal(written({ by: 'title', text: 'Close panel' }), 'page.getByTitle(/^\\s*Close\\s+panel\\s*$/)')
    assert.equal(written({ by: 'title', text: 'Close', dialect: 'playwright' }), "page.getByTitle('Close', { exact: false })")
  })

  test('XPath goes to locator() after xpath=, so Playwright never reads it as anything else', () => {
    assert.equal(written({ by: 'xpath', selector: '//li' }), "page.locator('xpath=//li')")
    assert.equal(written({ by: 'xpath', selector: '//li', within: [{ by: 'role', role: 'list' }] }), "page.getByRole('list').locator('xpath=//li')")
  })

  test("a filter's text goes as a pattern that reads the whole text, case and all, since Playwright's filter has no exact (R9)", () => {
    const items = { by: 'role', role: 'listitem' } as const
    assert.equal(written({ by: 'filter', hasText: 'Buy milk', within: [items] }), "page.getByRole('listitem').filter({ hasText: /^\\s*Buy\\s+milk\\s*$/ })")
    assert.equal(written({ by: 'filter', hasNotText: 'Milk', within: [items] }), "page.getByRole('listitem').filter({ hasNotText: /^\\s*Milk\\s*$/ })")
    assert.equal(written({ by: 'filter', hasText: { pattern: 'milk', flags: 'i' }, within: [items] }), "page.getByRole('listitem').filter({ hasText: /milk/i })")
    assert.equal(written({ by: 'filter', hasText: 'milk', within: [items], dialect: 'playwright' }), "page.getByRole('listitem').filter({ hasText: 'milk' })")
  })

  test("a test id takes a pattern through Playwright's own getByTestId, and another attribute through the selector it builds (C-004)", () => {
    assert.equal(written({ by: 'testId', value: { pattern: '^task-', flags: 'i' } }), 'page.getByTestId(/^task-/i)')
    assert.equal(written({ by: 'testId', value: 'save', attribute: 'data-test' }), `page.locator('internal:testid=[data-test="save"s]')`)
    assert.equal(written({ by: 'testId', value: { pattern: 'x', flags: '' }, attribute: 'data-cy', within: [{ by: 'role', role: 'list' }] }), "page.getByRole('list').locator('internal:testid=[data-cy=/x/]')")
    // The driver reads the attribute again, whatever made the recipe, as it reads a selector again.
    assert.throws(() => buildSteps(page, { by: 'testId', value: 'save', attribute: 'data-test"]' }), (error: unknown) => error instanceof Refusal)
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
    assert.equal(written({ by: 'and', locator: [{ by: 'title', text: 'Join' }], within: [{ by: 'role', role: 'button' }] }), "page.getByRole('button').and(page.getByTitle(/^\\s*Join\\s*$/))")
    const framed = locateIn(page, { by: 'or', locator: [{ by: 'text', text: 'Empty' }], within: [{ by: 'role', role: 'button' }], frame: [{ by: 'css', selector: 'iframe' }] })
    assert.ok(framed.ok)
    assert.equal(framed.locator.calls, "page.locator('iframe').contentFrame().getByRole('button').or(page.getByText('Empty', { exact: true }))")
  })

  test('a choice made after another chooses from what that one kept, and each step keeps what it chose from', () => {
    const recipe: LocatorRecipe = { by: 'pick', pick: 1, within: [{ by: 'css', selector: 'li', pick: 'first' }] }
    assert.equal(written(recipe), "page.locator('li').first().nth(1)")
    const { steps } = buildSteps(page, recipe)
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
    const located = locateIn(page, { by: 'css', selector: '//button' })
    assert.equal(located.ok ? 'built' : located.failure.class, 'usage')
    const exact = locateIn(page, { by: 'text', text: { pattern: 'Save', flags: '' }, exact: true })
    assert.equal(exact.ok ? 'built' : exact.failure.class, 'usage')
  })

  test("a test's string reaches Playwright only as one CSS or one XPath part, checked again where the selector is built (finding 1)", () => {
    for (const selector of ['_react=Checkout', '*retest-look=n', 'p:has-text("Saved")', 'a>>b', '"Saved"']) {
      assert.throws(() => buildSteps(page, { by: 'css', selector }), (error: unknown) => error instanceof Refusal, selector)
    }
    assert.throws(() => buildSteps(page, { by: 'xpath', selector: '//a>>retest-look=n' }), (error: unknown) => error instanceof Refusal)
    assert.throws(() => buildSteps(page, { by: 'role', role: 'button', within: [{ by: 'css', selector: 'li', pick: 0 }, { by: 'filter', has: [{ by: 'css', selector: '_vue=Cart' }] }] }), (error: unknown) => error instanceof Refusal)
    assert.equal(written({ by: 'css', selector: '[title="a >> b"]' }), "page.locator('[title=\"a >> b\"]')")
  })

  test('a recipe or a held locator that does not start with a finder is usage', () => {
    const filtered = locateIn(page, { by: 'filter', hasText: 'Milk' })
    assert.equal(filtered.ok ? 'built' : filtered.failure.class, 'usage')
    const held = locateIn(page, { by: 'and', locator: [{ by: 'pick', pick: 'first' }], within: [{ by: 'role', role: 'button' }] })
    assert.equal(held.ok ? 'built' : held.failure.class, 'usage')
  })

})

describe('a recipe inside frames', () => {
  test("its steps look in the frame its path's last element holds, each frame found inside the one before", () => {
    const located = locateIn(page, { by: 'text', text: 'Pay', frame: [{ by: 'css', selector: 'iframe#pay' }, { by: 'testId', value: 'card', within: [{ by: 'css', selector: 'form' }] }] })
    assert.ok(located.ok)
    assert.equal(located.locator.calls, "page.locator('iframe#pay').contentFrame().locator('form').getByTestId('card').contentFrame().getByText('Pay', { exact: true })")
  })

  test("a frame's element is found by the recipe's own rules, its dialect included", () => {
    const located = locateIn(page, { by: 'text', text: 'Pay', dialect: 'playwright', frame: [{ by: 'role', role: 'region', name: 'Payment' }] })
    assert.ok(located.ok)
    assert.equal(located.locator.calls, "page.getByRole('region', { name: 'Payment', exact: false }).contentFrame().getByText('Pay', { exact: false })")
  })
})
