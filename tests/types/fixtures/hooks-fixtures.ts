import { expect, test, type Page } from '@rehearsal-labs/retest'

// test.beforeAll, test.afterAll and test.extend(): a fixture is typed in every test and hook its `test` declares, and
// may use the pages and the fixtures beside it.

type TaskList = { readonly count: () => Promise<number> }

const extended = test.extend<{ title: string; list: TaskList }>({
  title: 'Release checklist',
  list: async ({ page, title }, use) => {
    await page.getByLabel('Title').fill(title)
    await use({ count: async () => 1 })
  },
})

test.beforeAll(async () => {})
test.afterAll(() => {})
extended.beforeAll(() => {})

extended('uses its fixtures', async ({ page, title, list }) => {
  const count: number = await list.count()
  await expect(page.getByLabel('Title')).toHaveValue(`${title} ${count}`)
})
extended.beforeEach(async ({ list }) => {
  await list.count()
})
extended.describe('a block', (inner) => {
  inner('takes a fixture inside a block', async ({ title }) => {
    const named: string = title
    expect(named).toBe('Release checklist')
  })
})
extended.for([{ added: 1 }])('counts $added more', async ({ list }, { added }) => {
  const total: number = added + (await list.count())
  expect(total).toBe(2)
})

const wider = extended.extend<{ owner: Page }>({
  owner: async ({ page, list }, use) => {
    await list.count()
    await use(page)
  },
})
wider('adds to the fixtures it extends', async ({ owner, title }) => {
  await owner.goto(title)
})

// A later extend() may give a fixture a new type, and a fixture may wrap the page or the one it replaces.
const changed = wider.extend<{ title: number; page: Page }>({
  title: 3,
  page: async ({ page }, use) => {
    await use(page)
  },
})
changed('sees the new type', async ({ page, title }) => {
  const count: number = title
  await page.goto(`/${count}`)
})

changed('keeps the old type', async ({ title }) => {
  const named: string = title // type-error TS2322 Type 'number' is not assignable to type 'string'.
  expect(named).toBe('3')
})
test.extend<{ count: () => number }>({ count: () => 3 }) // type-error TS2322 is not assignable to type
test.beforeAll(async ({ page }) => {}) // type-error TS2345 is not assignable to parameter of type '() => void | Promise<void>' // type-error TS7031 Binding element 'page' implicitly has an 'any' type.
extended('names a fixture it does not have', async ({ missing }) => {}) // type-error TS2339 Property 'missing' does not exist on type
test('has no fixtures before extend()', async ({ title }) => {}) // type-error TS2339 Property 'title' does not exist on type 'TestContext'
test.extend<{ count: number }>({ count: 'three' }) // type-error TS2322 Type 'string' is not assignable to type
