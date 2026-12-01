import type { LocatorRecipe } from '../../src/protocol/locator.ts'
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { ariaRoles } from '../../src/protocol/aria-role.ts'
import { retestChromiumCapabilities } from '../../src/browser/capabilities.ts'
import { commandCapabilities, locatorFormUndeclared } from '../../src/driver/capabilities.ts'
import { playwrightCapabilities, playwrightElectronCapabilities } from '../../src/driver/playwright/capabilities.ts'
import { describeEmptyStep, describeLocator, innerStepsOf, locatorProblem, locatorRecipeSchema, locatorTexts, newerFinder, playwrightParts, readSelector, testIdAttributeProblem, withTestIdAttribute, xpathProblem } from '../../src/protocol/locator.ts'
import { parse } from '../../src/protocol/schema.ts'

type Step = Record<string, unknown>

// A RegExp made in the description's own context reads back as the pattern a recipe carries.
function readMatch(value: unknown): unknown {
  if (Object.prototype.toString.call(value) !== '[object RegExp]' || typeof value !== 'object' || value === null) return value
  return { pattern: Reflect.get(value, 'source'), flags: Reflect.get(value, 'flags') }
}

function readOptions(value: unknown): Step {
  if (typeof value !== 'object' || value === null) return {}
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, readMatch(item)]))
}

// The steps a description's calls make, outermost first, as the recipe holds them.
class Chain {
  readonly steps: Step[]

  constructor(steps: Step[]) {
    this.steps = steps
  }

  getByTestId(value: unknown): Chain {
    return this.#then({ by: 'testId', value })
  }

  getByRole(role: unknown, extra: unknown): Chain {
    return this.#then({ by: 'role', role, ...readOptions(extra) })
  }

  getByLabel(text: unknown, extra: unknown): Chain {
    return this.#then({ by: 'label', text: readMatch(text), ...readOptions(extra) })
  }

  getByText(text: unknown, extra: unknown): Chain {
    return this.#then({ by: 'text', text: readMatch(text), ...readOptions(extra) })
  }

  getByPlaceholder(text: unknown, extra: unknown): Chain {
    return this.#then({ by: 'placeholder', text: readMatch(text), ...readOptions(extra) })
  }

  getByAltText(text: unknown, extra: unknown): Chain {
    return this.#then({ by: 'altText', text: readMatch(text), ...readOptions(extra) })
  }

  getByTitle(text: unknown, extra: unknown): Chain {
    return this.#then({ by: 'title', text: readMatch(text), ...readOptions(extra) })
  }

  // A selector Playwright reads as XPath is an XPath step, written after xpath= when it does not start with // or ..
  locator(selector: unknown): Chain {
    if (typeof selector !== 'string') return this.#then({ by: 'css', selector })
    if (selector.startsWith('xpath=')) return this.#then({ by: 'xpath', selector: selector.slice('xpath='.length) })
    if (/^\(*\/\//.test(selector) || selector.startsWith('..')) return this.#then({ by: 'xpath', selector })
    return this.#then({ by: 'css', selector })
  }

  filter(options: unknown): Chain {
    const read = Object.entries(typeof options === 'object' && options !== null ? options : {}).map(([key, item]) => [key, item instanceof Chain ? item.steps : readMatch(item)])
    return this.#then({ by: 'filter', ...Object.fromEntries(read) })
  }

  and(other: unknown): Chain {
    assert.ok(other instanceof Chain)
    return this.#then({ by: 'and', locator: other.steps })
  }

  or(other: unknown): Chain {
    assert.ok(other instanceof Chain)
    return this.#then({ by: 'or', locator: other.steps })
  }

  first(): Chain {
    return this.#pick('first')
  }

  last(): Chain {
    return this.#pick('last')
  }

  nth(index: unknown): Chain {
    return this.#pick(index)
  }

  recipe(): unknown {
    const last = this.steps.at(-1)
    const within = this.steps.slice(0, -1)
    return within.length === 0 ? last : { ...last, within }
  }

  #then(step: Step): Chain {
    return new Chain([...this.steps, step])
  }

  // A choice after a choice is a step of its own.
  #pick(pick: unknown): Chain {
    const last = this.steps.at(-1) ?? {}
    if ('pick' in last) return this.#then({ by: 'pick', pick })
    return new Chain([...this.steps.slice(0, -1), { ...last, pick }])
  }
}

// Runs a description as the calls it claims to be, and returns the recipe those calls would make.
function readBack(description: string): unknown {
  const start = new Chain([])
  const chain: unknown = runInNewContext(description, {
    getByTestId: (value: unknown) => start.getByTestId(value),
    getByRole: (role: unknown, extra: unknown) => start.getByRole(role, extra),
    getByLabel: (text: unknown, extra: unknown) => start.getByLabel(text, extra),
    getByText: (text: unknown, extra: unknown) => start.getByText(text, extra),
    getByPlaceholder: (text: unknown, extra: unknown) => start.getByPlaceholder(text, extra),
    getByAltText: (text: unknown, extra: unknown) => start.getByAltText(text, extra),
    getByTitle: (text: unknown, extra: unknown) => start.getByTitle(text, extra),
    locator: (selector: unknown) => start.locator(selector),
  })
  assert.ok(chain instanceof Chain)
  return chain.recipe()
}

const awkward = [
  '',
  "'",
  '"',
  '\\',
  "\\'",
  '\\"',
  '\n\r\t\b\f\v\0',
  '\u0001\u001f\u007f',
  '\u2028\u2029',
  '\ud800',
  '\udc00x',
  '😀 ünïcödé 日本',
  '</script><script>',
  '${injected}',
  "'); alert(1); ('",
  "', { exact: false }), ('",
]

describe('describeLocator', () => {
  test('writes each kind as the call that makes it', () => {
    const cases: [LocatorRecipe, string][] = [
      [{ by: 'testId', value: 'save-task' }, "getByTestId('save-task')"],
      [{ by: 'testId', value: { pattern: '^task-', flags: '' } }, 'getByTestId(/^task-/)'],
      [{ by: 'testId', value: 'save', attribute: 'data-test' }, "getByTestId('save')"],
      [{ by: 'role', role: 'button' }, "getByRole('button')"],
      [{ by: 'role', role: 'button', name: 'Save' }, "getByRole('button', { name: 'Save' })"],
      [{ by: 'role', role: 'button', name: 'Save', exact: false }, "getByRole('button', { name: 'Save', exact: false })"],
      [{ by: 'role', role: 'listitem', exact: false }, "getByRole('listitem', { exact: false })"],
      [{ by: 'label', text: 'Email' }, "getByLabel('Email')"],
      [{ by: 'label', text: 'Email', exact: false }, "getByLabel('Email', { exact: false })"],
      [{ by: 'text', text: 'Saved' }, "getByText('Saved')"],
      [{ by: 'text', text: 'Saved', exact: false }, "getByText('Saved', { exact: false })"],
      [{ by: 'placeholder', text: 'Search tasks' }, "getByPlaceholder('Search tasks')"],
      [{ by: 'css', selector: '.task > button' }, "locator('.task > button')"],
      [{ by: 'role', role: 'button', name: { pattern: '^Save', flags: 'i' } }, "getByRole('button', { name: /^Save/i })"],
      [{ by: 'text', text: { pattern: 'saved \\d+', flags: '' } }, 'getByText(/saved \\d+/)'],
      [{ by: 'role', role: 'listitem', pick: 'first' }, "getByRole('listitem').first()"],
      [{ by: 'role', role: 'listitem', pick: -1 }, "getByRole('listitem').nth(-1)"],
      [
        { by: 'role', role: 'button', name: 'Delete', within: [{ by: 'testId', value: 'tasks' }, { by: 'role', role: 'listitem', pick: 'last' }] },
        "getByTestId('tasks').getByRole('listitem').last().getByRole('button', { name: 'Delete' })",
      ],
    ]
    for (const [recipe, description] of cases) assert.equal(describeLocator(recipe), description)
  })

  test('leaves out exact when it is true, the default', () => {
    assert.equal(describeLocator({ by: 'role', role: 'button', name: 'Save', exact: true }), "getByRole('button', { name: 'Save' })")
    assert.equal(describeLocator({ by: 'role', role: 'button', exact: true }), "getByRole('button')")
    assert.equal(describeLocator({ by: 'label', text: 'Email', exact: true }), "getByLabel('Email')")
    assert.equal(describeLocator({ by: 'text', text: 'Saved', exact: true }), "getByText('Saved')")
  })

  test('escapes each value as a JavaScript string', () => {
    assert.equal(describeLocator({ by: 'testId', value: `it's "done"` }), `getByTestId('it\\'s "done"')`)
    assert.equal(describeLocator({ by: 'testId', value: 'a\\b' }), "getByTestId('a\\\\b')")
    assert.equal(describeLocator({ by: 'role', role: 'button', name: "Don't" }), "getByRole('button', { name: 'Don\\'t' })")
    assert.equal(describeLocator({ by: 'label', text: 'line\nbreak' }), "getByLabel('line\\nbreak')")
    assert.equal(describeLocator({ by: 'text', text: '\u2028' }), "getByText('\\u2028')")
  })

  test('every value of every kind reads back exactly, on one line', () => {
    for (const value of awkward) {
      const recipes: LocatorRecipe[] = [
        { by: 'testId', value },
        { by: 'role', role: 'button', name: value },
        { by: 'role', role: 'button', name: value, exact: false },
        { by: 'label', text: value },
        { by: 'label', text: value, exact: false },
        { by: 'text', text: value },
        { by: 'text', text: value, exact: false },
      ]
      for (const recipe of recipes) {
        const description = describeLocator(recipe)
        assert.deepEqual(readBack(description), recipe, `round trip of ${JSON.stringify(recipe)}`)
        assert.doesNotMatch(description, /[\n\r\u2028\u2029]/)
      }
    }
  })

  test('a chain, its picks and its patterns read back exactly', () => {
    const recipes: LocatorRecipe[] = [
      { by: 'css', selector: "li[data-state='done']", pick: 2, within: [{ by: 'placeholder', text: 'x', exact: false }] },
      { by: 'label', text: { pattern: 'e-?mail', flags: 'iu' }, within: [{ by: 'role', role: 'dialog', name: { pattern: 'Sign in', flags: '' }, pick: 'first' }] },
      { by: 'testId', value: 'box', pick: 'last', within: [{ by: 'css', selector: '.a' }, { by: 'text', text: 'b' }, { by: 'testId', value: 'c', pick: 0 }] },
    ]
    for (const recipe of recipes) assert.deepEqual(readBack(describeLocator(recipe)), recipe, JSON.stringify(recipe))
  })

  test("phase D's forms are written as the calls that make them, and read back exactly", () => {
    const items = { by: 'role', role: 'listitem' } as const
    const cases: [LocatorRecipe, string][] = [
      [{ by: 'role', role: 'heading', level: 2 }, "getByRole('heading', { level: 2 })"],
      [
        { by: 'role', role: 'button', name: 'Send', description: 'Sends the form', exact: false, disabled: true, pressed: false },
        "getByRole('button', { name: 'Send', description: 'Sends the form', exact: false, disabled: true, pressed: false })",
      ],
      [{ by: 'role', role: 'checkbox', checked: true, includeHidden: true }, "getByRole('checkbox', { checked: true, includeHidden: true })"],
      [{ by: 'altText', text: 'Company logo' }, "getByAltText('Company logo')"],
      [{ by: 'title', text: { pattern: 'close', flags: 'i' } }, 'getByTitle(/close/i)'],
      [{ by: 'xpath', selector: '//ul/li[2]' }, "locator('//ul/li[2]')"],
      [{ by: 'xpath', selector: '/html/body' }, "locator('xpath=/html/body')"],
      [{ by: 'filter', hasText: 'Buy milk', within: [items] }, "getByRole('listitem').filter({ hasText: 'Buy milk' })"],
      [{ by: 'filter', visible: true, within: [{ by: 'testId', value: 'save' }] }, "getByTestId('save').filter({ visible: true })"],
      [{ by: 'filter', hasText: 'Milk', visible: false, within: [items] }, "getByRole('listitem').filter({ hasText: 'Milk', visible: false })"],
      [
        { by: 'filter', has: [{ by: 'role', role: 'button', name: 'Remove' }], hasNot: [{ by: 'css', selector: 'del' }], hasNotText: { pattern: 'done', flags: 'i' }, within: [items] },
        "getByRole('listitem').filter({ has: getByRole('button', { name: 'Remove' }), hasNot: locator('del'), hasNotText: /done/i })",
      ],
      [{ by: 'and', locator: [{ by: 'title', text: 'Subscribe' }], within: [{ by: 'role', role: 'button' }] }, "getByRole('button').and(getByTitle('Subscribe'))"],
      [{ by: 'or', locator: [{ by: 'text', text: 'Empty' }], pick: 'first', within: [{ by: 'role', role: 'button', name: 'New' }] }, "getByRole('button', { name: 'New' }).or(getByText('Empty')).first()"],
      [{ by: 'pick', pick: 1, within: [{ by: 'css', selector: 'li', pick: 'first' }] }, "locator('li').first().nth(1)"],
      [{ by: 'pick', pick: 'last', within: [items, { by: 'filter', hasText: 'Milk', pick: 0 }] }, "getByRole('listitem').filter({ hasText: 'Milk' }).nth(0).last()"],
    ]
    for (const [recipe, description] of cases) {
      assert.equal(describeLocator(recipe), description)
      assert.deepEqual(readBack(description), recipe, description)
    }
    assert.equal(describeLocator({ by: 'role', role: 'button', description: 'Saves', exact: true, dialect: 'playwright' }), "getByRole('button', { description: 'Saves', exact: true })")
  })
})

describe('locatorProblem', () => {
  test('refuses what neither process can send: a broken pattern, exact beside a pattern, a selector of another syntax, a fractional index', () => {
    const cases: [LocatorRecipe, string][] = [
      [{ by: 'text', text: { pattern: '(', flags: '' } }, 'getByText() received a RegExp the page cannot read: Invalid regular expression: /(/: Unterminated group.'],
      [{ by: 'role', role: 'button', name: { pattern: 'x', flags: 'q' } }, "getByRole() received a RegExp the page cannot read: Invalid flags supplied to RegExp constructor 'q'."],
      [{ by: 'label', text: { pattern: 'x', flags: '' }, exact: true }, 'getByLabel() takes exact only with text. A RegExp says itself how it matches, so leave exact out.'],
      [{ by: 'css', selector: '  ' }, 'locator() takes a CSS or XPath selector, received an empty one.'],
      [{ by: 'css', selector: 'xpath=//a' }, 'A CSS step holds "xpath=//a", which is XPath. locator() makes an XPath step of a selector that starts with //, .. or xpath=.'],
      [{ by: 'css', selector: '(//a)[2]' }, 'A CSS step holds "(//a)[2]", which is XPath. locator() makes an XPath step of a selector that starts with //, .. or xpath=.'],
      [
        { by: 'css', selector: 'div >> text=Save' },
        'locator() takes a CSS or XPath selector, received "div >> text=Save". Retest does not chain selectors with >>: chain locators instead, as in locator(\'#list\').locator(\'li\'). Raw Playwright access has >>: give the test { raw: true } and call page.raw().',
      ],
      [{ by: 'testId', value: 'x', within: [{ by: 'role', role: 'list', pick: 0.5 }] }, 'nth() takes a whole number, counted from 0, received 0.5.'],
    ]
    // R9's refusals of Playwright's text forms carry the rule in their details too (lane C4).
    for (const [recipe, message] of cases) assert.deepEqual(locatorProblem(recipe), { class: 'usage', message, ...(message.startsWith('Refused: R9') ? { details: { rule: 'R9' } } : {}) }, JSON.stringify(recipe))
    for (const fine of [{ by: 'css', selector: 'a[href*="x=1"]' }, { by: 'text', text: { pattern: 'x', flags: 'gi' } }, { by: 'role', role: 'button', name: 'Save', exact: false }] as const) {
      assert.equal(locatorProblem(fine), undefined, JSON.stringify(fine))
    }
  })

  test("refuses by name what stays out of Retest, saying raw Playwright access has it, and phase D's forms that are not whole", () => {
    const items = { by: 'role', role: 'listitem' } as const
    const cases: [LocatorRecipe, string][] = [
      [
        { by: 'css', selector: 'text=Save' },
        'Refused: R9 whole-text\nlocator() takes a CSS or XPath selector, received "text=Save". text= is Playwright\'s text engine, which matches part of a text and ignores case, and Retest does not take it.\nUse getByText() or filter({ hasText }) instead, which match whole text. Raw Playwright access has Playwright\'s text engine: give the test { raw: true } and call page.raw().',
      ],
      [
        { by: 'css', selector: 'role=button[name="Save"]' },
        'locator() takes a CSS or XPath selector, received "role=button[name=\\"Save\\"]". role= is one of Playwright\'s selector engines, which Retest does not take: find with getByText(), getByRole() or another finder instead. Raw Playwright access has the role= engine: give the test { raw: true } and call page.raw().',
      ],
      [
        { by: 'css', selector: '"Save"' },
        'Refused: R9 whole-text\nlocator() takes a CSS or XPath selector, received "\\"Save\\"". A selector in quotes is Playwright\'s text engine, which matches part of a text and ignores case, and Retest does not take it.\nUse getByText() or filter({ hasText }) instead, which match whole text. Raw Playwright access has Playwright\'s text engine: give the test { raw: true } and call page.raw().',
      ],
      [
        { by: 'css', selector: 'li:has-text("Milk")' },
        'Refused: R9 whole-text\nlocator() takes a CSS or XPath selector, received "li:has-text(\\"Milk\\")". :has-text is Playwright\'s own, not CSS, which matches part of a text and ignores case, and Retest does not take it.\nUse getByText() or filter({ hasText }) instead, which match whole text. Raw Playwright access has :has-text: give the test { raw: true } and call page.raw().',
      ],
      [
        { by: 'xpath', selector: '//ul >> li' },
        'locator() takes a CSS or XPath selector, received "//ul >> li". Retest does not chain selectors with >>: chain locators instead, as in locator(\'#list\').locator(\'li\'). Raw Playwright access has >>: give the test { raw: true } and call page.raw().',
      ],
      [{ by: 'xpath', selector: ' ' }, 'locator() takes an XPath expression after xpath=, received none.'],
      [{ by: 'filter', hasText: 'Milk' }, "A locator starts with a finder, such as getByRole() or locator(), and this one starts with filter({ hasText: 'Milk' })."],
      [{ by: 'pick', pick: 1, frame: [{ by: 'and', locator: [items], within: [] }] }, "A locator starts with a finder, such as getByRole() or locator(), and this one starts with and(getByRole('listitem'))."],
      [{ by: 'filter', has: [], within: [items] }, 'A locator needs at least one step, and this one has none.'],
      [{ by: 'filter', hasText: { pattern: '(', flags: '' }, within: [items] }, 'filter() received a RegExp the page cannot read: Invalid regular expression: /(/: Unterminated group.'],
      [{ by: 'and', locator: [{ by: 'altText', text: { pattern: 'x', flags: '' }, exact: true }], within: [items] }, 'getByAltText() takes exact only with text. A RegExp says itself how it matches, so leave exact out.'],
      [
        { by: 'role', role: 'button', name: { pattern: 'pay', flags: '' }, description: { pattern: 'card', flags: '' }, exact: true },
        'getByRole() takes exact only with text. A RegExp says itself how it matches, so leave exact out.',
      ],
    ]
    // R9's refusals of Playwright's text forms carry the rule in their details too (lane C4).
    for (const [recipe, message] of cases) assert.deepEqual(locatorProblem(recipe), { class: 'usage', message, ...(message.startsWith('Refused: R9') ? { details: { rule: 'R9' } } : {}) }, JSON.stringify(recipe))
    const fine: LocatorRecipe[] = [
      { by: 'xpath', selector: '//li[@title=">>"]' },
      { by: 'css', selector: '[title="a >> b"]' },
      { by: 'css', selector: 'li:has(> button)' },
      { by: 'role', role: 'button', name: { pattern: 'pay', flags: '' }, description: 'Charges your card', exact: true },
      { by: 'filter', has: [items, { by: 'filter', hasText: 'x' }], within: [{ by: 'css', selector: 'ul' }] },
    ]
    for (const recipe of fine) assert.equal(locatorProblem(recipe), undefined, JSON.stringify(recipe))
  })

  test('the step that kept nothing is named, unless it is the whole locator', () => {
    const recipe: LocatorRecipe = { by: 'role', role: 'button', within: [{ by: 'testId', value: 'tasks' }, { by: 'role', role: 'listitem', pick: 4 }] }
    assert.equal(describeEmptyStep(recipe, { step: 0, matched: 0 }), "getByTestId('tasks') matched no element.")
    assert.equal(describeEmptyStep(recipe, { step: 1, matched: 2 }), "getByTestId('tasks').getByRole('listitem') matched 2 elements, and nth(4) keeps none of them.")
    assert.equal(describeEmptyStep(recipe, { step: 2, matched: 0 }), undefined)
    assert.equal(describeEmptyStep({ by: 'text', text: 'x', pick: 'first' }, { step: 0, matched: 0 }), undefined)
  })

  test('a choice after a choice names what the steps before it kept, and a filter that kept nothing is named as a step', () => {
    const chosen: LocatorRecipe = { by: 'pick', pick: 1, within: [{ by: 'css', selector: 'li', pick: 'first' }] }
    assert.equal(describeEmptyStep(chosen, { step: 1, matched: 1 }), "locator('li').first() matched 1 element, and nth(1) keeps none of them.")
    const filtered: LocatorRecipe = { by: 'role', role: 'button', within: [{ by: 'role', role: 'listitem' }, { by: 'filter', hasText: 'Milk' }] }
    assert.equal(describeEmptyStep(filtered, { step: 1, matched: 0 }), "getByRole('listitem').filter({ hasText: 'Milk' }) matched no element.")
  })
})

describe("the forms Retest's own drivers do not find", () => {
  test('each is named by the member that makes it, the first one in the frames, the steps and the locators they hold', () => {
    const cases: [LocatorRecipe, string | undefined][] = [
      [{ by: 'role', role: 'button', name: 'Save', exact: false, pick: 'first' }, undefined],
      [{ by: 'css', selector: 'li', within: [{ by: 'testId', value: 'x' }] }, undefined],
      [{ by: 'xpath', selector: '//li' }, 'XPath'],
      [{ by: 'altText', text: 'Logo' }, 'getByAltText()'],
      [{ by: 'title', text: 'Close' }, 'getByTitle()'],
      [{ by: 'role', role: 'heading', level: 1 }, "getByRole()'s level"],
      [{ by: 'role', role: 'button', checked: false }, "getByRole()'s checked"],
      [{ by: 'role', role: 'button', description: 'x', includeHidden: true }, "getByRole()'s description"],
      [{ by: 'filter', hasText: 'Milk', within: [{ by: 'role', role: 'listitem' }] }, 'filter()'],
      [{ by: 'and', locator: [{ by: 'testId', value: 'x' }], within: [{ by: 'role', role: 'button' }] }, 'and()'],
      [{ by: 'or', locator: [{ by: 'testId', value: 'x' }], within: [{ by: 'role', role: 'button' }] }, 'or()'],
      [{ by: 'pick', pick: 'last', within: [{ by: 'css', selector: 'li', pick: 0 }] }, 'last() after another choice'],
      [{ by: 'text', text: 'Pay', frame: [{ by: 'xpath', selector: '//iframe' }] }, 'XPath'],
    ]
    for (const [recipe, member] of cases) assert.equal(newerFinder(recipe), member, JSON.stringify(recipe))
  })

  test("a page whose driver did not declare locatorForms is refused with the one error, naming the member, and nothing is sent", () => {
    const filtered: LocatorRecipe = { by: 'filter', hasText: 'Milk', within: [{ by: 'role', role: 'listitem' }] }
    assert.equal(locatorFormUndeclared(retestChromiumCapabilities, [{ by: 'testId', value: 'save' }]), undefined)
    assert.equal(locatorFormUndeclared(playwrightCapabilities('webkit'), [filtered]), undefined)
    assert.equal(locatorFormUndeclared(playwrightElectronCapabilities, [filtered]), undefined)
    assert.deepEqual(locatorFormUndeclared(retestChromiumCapabilities, [{ by: 'testId', value: 'save' }, filtered]), {
      class: 'unsupported',
      message: "Not supported: locatorForms\nRetest's own Chromium driver cannot find with filter().\nRun this test on the Playwright driver: set RETEST_DRIVER=playwright.",
      details: { finder: 'filter()', capability: 'locatorForms', driver: 'retest', drives: 'chromium', inputSent: false },
    })
    assert.deepEqual(commandCapabilities({ kind: 'observe', locator: filtered }), ['locatorForms'])
    assert.deepEqual(commandCapabilities({ kind: 'click', locator: { by: 'xpath', selector: '//a' } }), ['click', 'locatorForms'])
    assert.deepEqual(commandCapabilities({ kind: 'click', locator: { by: 'css', selector: 'a' } }), ['click'])
  })
})

describe('locatorTexts', () => {
  test('reads every text a locator matches, in its frames, its steps and the locators they hold, and how it matches it', () => {
    const recipe: LocatorRecipe = {
      by: 'filter',
      has: [{ by: 'altText', text: 'Logo', exact: false }],
      hasText: 'Paid',
      hasNotText: { pattern: 'refund', flags: 'i' },
      within: [{ by: 'role', role: 'row', name: 'Order', description: 'Shipped' }, { by: 'xpath', selector: '//td' }],
      frame: [{ by: 'title', text: 'Receipt' }],
    }
    assert.deepEqual(locatorTexts(recipe), [
      { text: 'Receipt', exact: true, named: 'text' },
      { text: 'Order', exact: true, named: 'name' },
      { text: 'Shipped', exact: true, named: 'description' },
      { text: '//td', exact: true, named: 'selector' },
      { text: 'Paid', exact: true, named: 'text' },
      { text: 'refund', exact: false, named: 'pattern' },
      { text: 'Logo', exact: false, named: 'text' },
    ])
  })
})

// Phase review, finding 1: Playwright's parser reads a selector string as more than CSS in ways 0.5.2's check missed. Each
// string of the finding is refused by name, and each near miss, plain CSS that only looks like one, goes on as CSS.
describe('a CSS step that Playwright would read as more than CSS', () => {
  test('is refused by name, whatever spelling reaches another engine', () => {
    const refused: [string, RegExp][] = [
      ['_react=Checkout', /"_react=Checkout"\. _react= is one of Playwright's selector engines, which Retest does not take/],
      ['_vue=Cart', /_vue= is one of Playwright's selector engines/],
      ['*css=button', /\*css= is one of Playwright's selector engines/],
      ['*retest-look=n', /\*retest-look= is one of Playwright's selector engines/],
      ['retest-look=n', /retest-look= is one of Playwright's selector engines/],
      ['  internal:role=button', /internal:role= is one of Playwright's selector engines/],
      ['nth=0', /nth= is one of Playwright's selector engines/],
      ['data-testid=x', /data-testid= is one of Playwright's selector engines/],
      ['button>>text=saved', /Retest does not chain selectors with >>/],
      ['x>>retest-look=a:r9:1:', /Retest does not chain selectors with >>/],
      ['li >>nth=1', /Retest does not chain selectors with >>/],
      ['a\\">>b', /Retest does not chain selectors with >>/],
      ['"Saved"', /A selector in quotes is Playwright's text engine/],
      [" 'Saved' ", /A selector in quotes is Playwright's text engine/],
      ['p:has-text("Saved")', /:has-text is Playwright's own, not CSS/],
      ['p:text("Saved")', /:text is Playwright's own, not CSS/],
      ['p:TEXT-IS("Saved")', /:text-is is Playwright's own, not CSS/],
      ['p:text-matches("sav", "i")', /:text-matches is Playwright's own, not CSS/],
      ['button:visible', /:visible is Playwright's own, not CSS, and Retest does not take it: keep what is shown with filter\(\{ visible: true \}\), or check it with toBeVisible\(\)/],
      ['input:above(#name)', /:above is Playwright's own, not CSS, and Retest does not take it: find the element by what it is/],
      ['input:below(#name)', /:below is Playwright's own/],
      ['input:right-of(#name)', /:right-of is Playwright's own/],
      ['input:left-of(#name)', /:left-of is Playwright's own/],
      ['input:near(#name, 120)', /:near is Playwright's own/],
      [':nth-match(li, 2)', /:nth-match is Playwright's own, not CSS, and Retest does not take it: choose one with nth\(\) instead/],
      ['div:light(span)', /:light is Playwright's own, not CSS, and Retest does not take it: every finder of Retest's looks through open shadow roots already/],
      ['li:not(:has-text("x"))', /:has-text is Playwright's own/],
    ]
    for (const [selector, message] of refused) {
      const problem = locatorProblem({ by: 'css', selector })
      assert.equal(problem?.class, 'usage', selector)
      assert.match(problem?.message ?? '', message, selector)
      assert.ok('problem' in readSelector(selector), selector)
    }
  })

  test('its near misses are plain CSS, and go on as CSS', () => {
    const plain = [
      '[title="a >> b"]',
      "[title='a>>b']",
      '[data-note="text=Saved"]',
      'a[href*="x=1"]',
      'li:has(> button)',
      'li:not(.done)',
      ':is(h1, h2)',
      'li:where(.a)',
      ':scope > li',
      'a:visited',
      'p:first-child',
      '[data-state=":visible"]',
      '.status\\:visible',
      'input:checked',
      'p::before',
      'my-element',
      'li:nth-child(2)',
      'li:nth-of-type(2n)',
      'p[lang|=en]',
    ]
    for (const selector of plain) {
      assert.equal(locatorProblem({ by: 'css', selector }), undefined, selector)
      assert.deepEqual(readSelector(selector), { by: 'css', selector }, selector)
    }
  })

  // Second review, finding 1: Playwright's tokenizer decodes escapes inside a name and drops comments before a token, so
  // each of these reaches its text engine unless Retest reads the CSS as tokens too.
  test("Playwright's own pseudo-classes are found as its tokenizer reads them: escaped, after a comment, in any case", () => {
    const refused: [string, string][] = [
      ['li:has\\-text("Saved")', 'has-text'],
      ['li:\\74 ext("Saved")', 'text'],
      ['li:has-tex\\74 ("Saved")', 'has-text'],
      ['li:/**/has-text("Saved")', 'has-text'],
      ['/*"*/li:has-text("Saved")/*"*/', 'has-text'],
      ["/*'*/li:text('Saved')/*'*/", 'text'],
      ['li:HAS\\-TEXT("Saved")', 'has-text'],
      ['li:\\68 \\61 s-text("Saved")', 'has-text'],
      ['li:has\\2d text("Saved")', 'has-text'],
      ['li:text\\-is("Saved")', 'text-is'],
      ['li:text-matches/**/("sav")', 'text-matches'],
      ['button:vis\\69 ble', 'visible'],
      ['button:\\VISIBLE', 'visible'],
      ['input:ne\\61 r(#name)', 'near'],
      ['div:\\6c ight(span)', 'light'],
      ['li:not(:has\\-text("x"))', 'has-text'],
      ['li:nth-child(2 of :has-text("x"))', 'has-text'],
      ['[data-x=a:has-text(b)]', 'has-text'],
    ]
    for (const [selector, name] of refused) {
      const read = readSelector(selector)
      assert.ok('problem' in read, selector)
      assert.match(read.problem, new RegExp(`\\. :${name} is Playwright's own, not CSS`), selector)
      assert.equal(locatorProblem({ by: 'css', selector })?.class, 'usage', selector)
    }
  })

  test('a CSS comment and an escape inside a pseudo-class name are refused by name, since a port could drift', () => {
    const comment = /It holds a CSS comment, which Retest does not take in a selector: remove the comment\. Raw Playwright access has selectors with CSS comments: give the test \{ raw: true \} and call page\.raw\(\)\.$/
    for (const selector of ['li/**/.done', 'li /* the list */', '/**/li', 'ul >/**/> li', '/**/_react=X', '/**/"Saved"', '/**///li', 'li/*']) {
      const read = readSelector(selector)
      assert.ok('problem' in read, selector)
      assert.match(read.problem, comment, selector)
    }
    assert.deepEqual(readSelector('a:hov\\65 r'), {
      problem: 'locator() takes a CSS or XPath selector, received "a:hov\\\\65 r". The name of its pseudo-class :hover is written with an escape, which Retest does not take: write :hover as it is. Raw Playwright access has escapes in a pseudo-class name: give the test { raw: true } and call page.raw().',
    })
    assert.ok('problem' in readSelector('li:first\\-child'))
  })

  test('escapes outside a pseudo-class name and comment marks inside a string stay plain CSS, as utility classes need', () => {
    const plain = [
      '.md\\:flex',
      '.w-1\\/2',
      '#\\31 23',
      '.\\32 xl\\:text-lg',
      '.hover\\:bg-blue-500:hover',
      '.\\[mask\\]',
      '.sm\\:hidden > li:first-child',
      '[title="/* not a comment */"]',
      '[data-x="a:has-text(b)"]',
      "[data-x='li:/**/text(b)']",
      '.status\\:visible',
      'li\\:has-text',
    ]
    for (const selector of plain) assert.deepEqual(readSelector(selector), { by: 'css', selector }, selector)
  })

  test('the engine prefix, >>, a quoted string and the XPath start keep Playwright\'s own reading when escaped or commented', () => {
    // An escape keeps a part from naming an engine, as Playwright's name rule reads the raw part: it is CSS to both.
    assert.deepEqual(readSelector('_rea\\ct=X'), { by: 'css', selector: '_rea\\ct=X' })
    assert.ok('problem' in readSelector('_react=X'))
    // An escaped > is no >> to Playwright's split, and no combinator pair to the tokenizer.
    assert.deepEqual(readSelector('li \\>> b'), { by: 'css', selector: 'li \\>> b' })
    assert.ok('problem' in readSelector('li >> b'))
    // An escaped quote starts no quoted string: Playwright reads CSS, a type selector the page never matches.
    assert.deepEqual(readSelector('\\"Saved\\"'), { by: 'css', selector: '\\"Saved\\"' })
    // An escaped slash starts no XPath.
    assert.deepEqual(readSelector('\\/\\/li'), { by: 'css', selector: '\\/\\/li' })
    assert.deepEqual(readSelector('//li'), { by: 'xpath', selector: '//li' })
  })

  test("Playwright's split is read as its parser reads it: quotes, backticks and escapes hide >>, and a text= body ignores quotes", () => {
    assert.deepEqual(playwrightParts('a >> b'), ['a', 'b'])
    assert.deepEqual(playwrightParts('[x="a >> b"] >> c'), ['[x="a >> b"]', 'c'])
    assert.deepEqual(playwrightParts('[x=`a >> b`]'), ['[x=`a >> b`]'])
    assert.deepEqual(playwrightParts('a\\>>b'), ['a\\>>b'])
    assert.deepEqual(playwrightParts('text=it\'s >> b'), ['text=it\'s', 'b'])
    assert.deepEqual(playwrightParts('no split'), ['no split'])
  })

  test('XPath reaches only the XPath engine: with xpath= in front, one part, whatever the expression holds', () => {
    assert.equal(xpathProblem('//p[text()="a >> b"]'), undefined)
    assert.match(xpathProblem('//p >> text=x') ?? '', /Retest does not chain selectors with >>/)
    assert.match(xpathProblem('//p>>retest-look=n') ?? '', /Retest does not chain selectors with >>/)
    assert.deepEqual(readSelector('xpath=//p >> b'), { problem: 'locator() takes a CSS or XPath selector, received "xpath=//p >> b". Retest does not chain selectors with >>: chain locators instead, as in locator(\'#list\').locator(\'li\'). Raw Playwright access has >>: give the test { raw: true } and call page.raw().' })
    assert.match(locatorProblem({ by: 'xpath', selector: '//a >>css=b' })?.message ?? '', /Retest does not chain selectors with >>/)
  })
})

describe('readSelector', () => {
  test('reads XPath as Playwright does, and CSS otherwise', () => {
    assert.deepEqual(readSelector('//li'), { by: 'xpath', selector: '//li' })
    assert.deepEqual(readSelector('(//li)[2]'), { by: 'xpath', selector: '(//li)[2]' })
    assert.deepEqual(readSelector('..'), { by: 'xpath', selector: '..' })
    assert.deepEqual(readSelector('xpath=/html/body'), { by: 'xpath', selector: '/html/body' })
    assert.deepEqual(readSelector('ul > li'), { by: 'css', selector: 'ul > li' })
    assert.deepEqual(readSelector(''), { problem: 'locator() takes a CSS or XPath selector, received an empty one.' })
  })
})

// C-004: a test id read from the attribute the config names, and a pattern.
describe('a test id', () => {
  test('takes its attribute only as a plain name, so nothing reaches the selector it goes into', () => {
    for (const name of ['data-testid', 'data-test', 'data-cy', 'data-qa', 'data-test-id', 'testid', 'data_qa']) assert.equal(testIdAttributeProblem(name), undefined, name)
    const refused = ['data-test"]', "data-test']", 'data-test]', 'data-test=x', 'data test', 'data>>x', 'data/**/x', 'data,test', '1data', '-data', '', 'data-tést', 'xpath=//a', 'data\\test']
    for (const name of refused) {
      assert.equal(testIdAttributeProblem(name), `testIdAttribute takes a plain attribute name of letters, digits, - and _, such as 'data-test', received ${JSON.stringify(name)}.`, name)
      assert.deepEqual(locatorProblem({ by: 'testId', value: 'save', attribute: name }), { class: 'usage', message: testIdAttributeProblem(name) }, name)
    }
  })

  test('takes a pattern its page can read, and refuses one it cannot', () => {
    assert.equal(locatorProblem({ by: 'testId', value: { pattern: '^task-\\d+$', flags: 'i' } }), undefined)
    assert.deepEqual(locatorProblem({ by: 'testId', value: { pattern: '(', flags: '' } }), { class: 'usage', message: 'getByTestId() received a RegExp the page cannot read: Invalid regular expression: /(/: Unterminated group.' })
    assert.equal(parse(locatorRecipeSchema, { by: 'testId', value: { pattern: 'x', flags: '' }, attribute: 'data-test' }).ok, true)
    assert.equal(parse(locatorRecipeSchema, { by: 'testId', value: 'x', attribute: 3 }).ok, false)
  })

  test('names the attribute in every test id step, frames, steps and held locators included, and keeps one a step names', () => {
    const recipe: LocatorRecipe = {
      by: 'filter',
      has: [{ by: 'testId', value: 'remove' }],
      within: [{ by: 'testId', value: 'tasks' }, { by: 'and', locator: [{ by: 'testId', value: { pattern: 'x', flags: '' } }] }],
      frame: [{ by: 'testId', value: 'payment', attribute: 'data-qa' }],
    }
    assert.deepEqual(withTestIdAttribute(recipe, 'data-test'), {
      by: 'filter',
      has: [{ by: 'testId', value: 'remove', attribute: 'data-test' }],
      within: [{ by: 'testId', value: 'tasks', attribute: 'data-test' }, { by: 'and', locator: [{ by: 'testId', value: { pattern: 'x', flags: '' }, attribute: 'data-test' }] }],
      frame: [{ by: 'testId', value: 'payment', attribute: 'data-qa' }],
    })
    assert.equal(withTestIdAttribute(recipe, 'data-testid'), recipe)
    assert.deepEqual(withTestIdAttribute({ by: 'role', role: 'button' }, 'data-test'), { by: 'role', role: 'button' })
  })

  test("is a newer form on Retest's own drivers with a pattern or another attribute, and an old one as plain text", () => {
    assert.equal(newerFinder({ by: 'testId', value: 'save' }), undefined)
    assert.equal(newerFinder({ by: 'testId', value: { pattern: 'save', flags: '' } }), 'a RegExp in getByTestId()')
    assert.equal(newerFinder({ by: 'testId', value: 'save', attribute: 'data-test' }), 'testIdAttribute')
    assert.equal(newerFinder({ by: 'role', role: 'button', within: [{ by: 'testId', value: 'list', attribute: 'data-cy' }] }), 'testIdAttribute')
  })
})

describe('innerStepsOf', () => {
  test('a locator another holds keeps its finders, picks and text filters, and holds no locator of its own', () => {
    assert.deepEqual(innerStepsOf({ by: 'filter', hasText: 'x', pick: 0, within: [{ by: 'css', selector: 'li' }] }), [{ by: 'css', selector: 'li' }, { by: 'filter', hasText: 'x', pick: 0 }])
    assert.equal(innerStepsOf({ by: 'filter', has: [{ by: 'css', selector: 'b' }], within: [{ by: 'css', selector: 'li' }] }), undefined)
    assert.equal(innerStepsOf({ by: 'or', locator: [{ by: 'css', selector: 'b' }], within: [{ by: 'css', selector: 'li' }] }), undefined)
  })
})

describe('locatorRecipeSchema', () => {
  test('accepts every kind', () => {
    const recipes: LocatorRecipe[] = [
      { by: 'testId', value: 'save-task' },
      { by: 'role', role: 'button' },
      { by: 'role', role: 'heading', name: 'Tasks', exact: true },
      { by: 'label', text: 'Email', exact: false },
      { by: 'text', text: 'Saved' },
      { by: 'placeholder', text: { pattern: 'search', flags: 'i' } },
      { by: 'css', selector: 'ul > li', pick: -2 },
      { by: 'role', role: 'button', pick: 'last', within: [{ by: 'testId', value: 'tasks', pick: 'first' }, { by: 'css', selector: 'li' }] },
    ]
    for (const recipe of recipes) assert.deepEqual(parse(locatorRecipeSchema, recipe), { ok: true, value: recipe })
  })

  test('a step inside within takes no within of its own, and a pick is first, last or a whole number', () => {
    assert.equal(parse(locatorRecipeSchema, { by: 'text', text: 'x', within: [{ by: 'testId', value: 'a', within: [] }] }).ok, false)
    assert.equal(parse(locatorRecipeSchema, { by: 'text', text: 'x', pick: 'second' }).ok, false)
    assert.equal(parse(locatorRecipeSchema, { by: 'text', text: 'x', pick: 1.5 }).ok, false)
    assert.equal(parse(locatorRecipeSchema, { by: 'text', text: { pattern: 'x' } }).ok, false)
    assert.equal(parse(locatorRecipeSchema, { by: 'filter', visible: 'yes', within: [{ by: 'testId', value: 'save' }] }).ok, false)
  })

  test('rejects a role that is not a WAI-ARIA 1.2 role', () => {
    for (const role of ['buton', 'Button', 'widget', 'landmark', 'image', '']) {
      const result = parse(locatorRecipeSchema, { by: 'role', role })
      assert.equal(result.ok, false, role)
      if (result.ok) continue
      assert.equal(result.issues.length, 1)
      assert.equal(result.issues[0]?.path, '$.role')
      assert.match(result.issues[0]?.message ?? '', /^expected one of "alert", .*"treeitem", received /)
    }
  })

  test('rejects an unknown kind and keys that belong to another kind', () => {
    assert.deepEqual(parse(locatorRecipeSchema, { by: 'sizzle', value: '//button' }), {
      ok: false,
      issues: [{ path: '$.by', message: 'expected one of "testId", "role", "label", "text", "placeholder", "altText", "title", "css", "xpath", "pick", "filter", "and", "or", received "sizzle"' }],
    })
    assert.deepEqual(parse(locatorRecipeSchema, { by: 'role', role: 'heading', level: 0 }), {
      ok: false,
      issues: [{ path: '$.level', message: 'expected integer >= 1, received 0' }],
    })
    assert.equal(parse(locatorRecipeSchema, { by: 'filter', has: [{ by: 'and', locator: [] }], within: [{ by: 'css', selector: 'li' }] }).ok, false, 'a held locator holds none of its own')
    assert.equal(parse(locatorRecipeSchema, { by: 'pick', within: [{ by: 'css', selector: 'li' }] }).ok, false, 'a pick step names its choice')
    assert.deepEqual(parse(locatorRecipeSchema, { by: 'testId', value: 'x', exact: true }), {
      ok: false,
      issues: [{ path: '$.exact', message: 'unknown key' }],
    })
    assert.deepEqual(parse(locatorRecipeSchema, { by: 'role', role: 'button', text: 'Save' }), {
      ok: false,
      issues: [{ path: '$.text', message: 'unknown key' }],
    })
    assert.deepEqual(parse(locatorRecipeSchema, { by: 'label', text: 'Email', exact: 'yes' }), {
      ok: false,
      issues: [{ path: '$.exact', message: 'expected boolean, received "yes"' }],
    })
    assert.deepEqual(parse(locatorRecipeSchema, { by: 'text' }), {
      ok: false,
      issues: [{ path: '$.text', message: 'missing required key' }],
    })
  })
})

describe('ariaRoles', () => {
  test('lists the 82 WAI-ARIA 1.2 roles an author may use, once each and no abstract role', () => {
    assert.equal(ariaRoles.length, 82)
    assert.equal(new Set(ariaRoles).size, ariaRoles.length)
    const listed: readonly string[] = ariaRoles
    for (const abstract of ['command', 'composite', 'input', 'landmark', 'range', 'roletype', 'section', 'sectionhead', 'select', 'structure', 'widget', 'window']) {
      assert.equal(listed.includes(abstract), false, abstract)
    }
    for (const role of ['button', 'textbox', 'searchbox', 'combobox', 'checkbox', 'switch', 'spinbutton', 'listitem', 'heading', 'generic', 'none', 'presentation']) {
      assert.equal(listed.includes(role), true, role)
    }
  })
})
