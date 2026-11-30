import type { AriaRole } from '../../src/protocol/aria-role.ts'
import type { LocatorRecipe } from '../../src/protocol/locator.ts'
import type { Matches } from '../../src/driver/playwright/locators.ts'
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { buildSteps, locateIn } from '../../src/driver/playwright/locators.ts'

// The locator translation followed with no browser: a stand-in with Playwright's finders writes down each call it gets,
// in Playwright's own spelling, so a recipe can be held to the exact Playwright locator it becomes.

type TextOptions = { exact?: boolean }

class Written implements Matches<Written> {
  readonly calls: string

  constructor(calls: string) {
    this.calls = calls
  }

  getByRole(role: AriaRole, options?: { name?: string | RegExp; exact?: boolean }): Written {
    return this.#then(`getByRole(${shown(role)}${optionsOf(options)})`)
  }

  getByTestId(testId: string): Written {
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

  locator(selector: string): Written {
    return this.#then(`locator(${shown(selector)})`)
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

  or(other: Written): Written {
    return this.#then(`or(${other.calls})`)
  }

  and(other: Written): Written {
    return this.#then(`and(${other.calls})`)
  }

  #then(call: string): Written {
    return new Written(`${this.calls}.${call}`)
  }
}

function shown(value: string | RegExp): string {
  return typeof value === 'string' ? `'${value}'` : String(value)
}

function optionsOf(options: { name?: string | RegExp; exact?: boolean } | undefined): string {
  if (options === undefined) return ''
  const parts = [...(options.name === undefined ? [] : [`name: ${shown(options.name)}`]), ...(options.exact === undefined ? [] : [`exact: ${String(options.exact)}`])]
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

describe('a recipe the translation refuses', () => {
  test('one the parent refuses is usage, before any finder is asked', () => {
    const located = locateIn(page, { by: 'css', selector: '//button' })
    assert.equal(located.ok ? 'built' : located.failure.class, 'usage')
    const exact = locateIn(page, { by: 'text', text: { pattern: 'Save', flags: '' }, exact: true })
    assert.equal(exact.ok ? 'built' : exact.failure.class, 'usage')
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
