import { expect, secret, test } from 'retest'

// Every matcher's argument is typed by what it checks. Each marked line fails the type check.
test('value matchers', async ({ page }) => {
  const task = { title: 'Release checklist', done: false }
  const tags: readonly string[] = ['smoke']
  const count: number = 2
  expect(task).toEqual({ title: 'Release checklist', done: true })
  expect(new Map([['a', 1]])).toEqual(new Map([['a', 1]]))
  expect(tags).toContain('smoke')
  expect('Release checklist').toContain('Release')
  expect('Release checklist').toMatch(/release/i)
  expect(task).toEqual({ title: 'Release checklist', done: false, extra: 1 }) // type-error TS2353 'extra' does not exist in type '{ title: string; done: boolean; }'
  expect(task).toEqual({ title: 'Release checklist', done: 'no' }) // type-error TS2322 Type 'string' is not assignable to type 'boolean'
  expect(count).toEqual('2') // type-error TS2345 Argument of type 'string' is not assignable to parameter of type 'number'
  expect(tags).toContain(3) // type-error TS2345 Argument of type 'number' is not assignable to parameter of type 'string'
  expect('Release checklist').toContain(/Release/) // type-error TS2345 Argument of type 'RegExp' is not assignable to parameter of type 'string'
  expect(count).toContain(2) // type-error TS2349 RetestTypeError<"toContain looks in a string, an array or another iterable.">
  expect('Release checklist').toMatch('Release')
  expect(count).toMatch(/2/) // type-error TS2349 RetestTypeError<"toMatch is for strings.">
  await expect(count).toBeHidden() // type-error TS2349 RetestTypeError<"toBeHidden is for locators. Use toBe on a value.">
  await expect(count).toHaveCount(2) // type-error TS2349 RetestTypeError<"toHaveCount is for locators. Use toBe on a value.">
  await expect(page.getByRole('listitem')).toHaveCount(2)
})

test('locator matchers', async ({ page }) => {
  const items = page.getByRole('listitem')
  await expect(items).toHaveText(['One', 'Two'])
  await expect(items).toHaveCount(2)
  await expect(page.getByRole('dialog')).toBeHidden()
  await expect(page.getByLabel('Title')).toHaveValue('Release checklist')
  await expect(items).toHaveText(['One', 2]) // type-error TS2322 Type 'number' is not assignable to type 'string | RegExp'
  await expect(items).toHaveCount('2') // type-error TS2345 Argument of type 'string' is not assignable to parameter of type 'number'
  await expect(page.getByLabel('Title')).toHaveValue(3) // type-error TS2345 Argument of type 'number' is not assignable to parameter of type 'string | RegExp'
  await expect(page.getByLabel('Password')).toHaveValue(secret('password')) // type-error TS2345 Argument of type 'Secret' is not assignable to parameter of type 'string | RegExp'
  expect(items).toEqual(['One']) // type-error TS2349 RetestTypeError<"toEqual is for values. Use toHaveText on a locator.">
  expect(items).toContain('One') // type-error TS2349 RetestTypeError<"toContain is for values. Use toHaveText on a locator.">
})

test('matchers this release added, their negations and their own timeout', async ({ page }) => {
  const agree = page.getByLabel('I agree')
  await expect(agree).toBeChecked()
  await expect(agree).not.toBeChecked({ timeout: 2000 })
  await expect(page.getByRole('button', { name: /save/i })).toBeEnabled()
  await expect(page.getByRole('button').nth(1)).toBeDisabled()
  await expect(page.getByRole('status')).toContainText('saved')
  await expect(page.getByRole('status')).toContainText(/saved \d+/)
  await expect(page.getByRole('listitem')).toHaveText([/^One/, 'Two'])
  await expect(page.getByLabel('Title')).toHaveValue(/^Release/)
  await expect(page.getByRole('dialog')).not.toBeVisible()
  await expect(page).toHaveURL('/tasks')
  await expect(page).not.toHaveURL(/login/)
  await expect(page).toHaveTitle('Tasks', { timeout: 1000 })
  await expect(agree).not.not.toBeChecked() // type-error TS2339 Property 'toBeChecked' does not exist on type 'RetestTypeError<".not is written once.">'
  await expect(agree).toBeChecked({ timeout: '2s' }) // type-error TS2322 Type 'string' is not assignable to type 'number'
  await expect(agree).toBeChecked({ checked: false })
  await expect(page.getByRole('status')).toContainText(['saved'])
  await expect(page).toHaveURL(3) // type-error TS2769 No overload matches this call.
  await expect(page).toHaveText('Tasks') // type-error TS2551 Property 'toHaveText' does not exist on type 'PageAssertions'
  await expect(agree).toHaveURL('/tasks') // type-error TS2551 Property 'toHaveURL' does not exist on type 'LocatorAssertions'
  expect(3).not.toBe(4)
  await expect(3).toBeChecked() // type-error TS2349 RetestTypeError<"toBeChecked is for locators. Use toBe on a value.">
  await expect('Tasks').toHaveTitle('Tasks') // type-error TS2349 RetestTypeError<"toHaveTitle is for a page. Use toBe on a value.">
})

test('secrets', async ({ page }) => {
  const password = secret('password')
  await page.getByLabel('Password').fill(password)
  expect(password).toBe('hunter2') // type-error TS2339 Property 'toBe' does not exist on type 'RetestTypeError<"A secret cannot be compared or printed.">'
  expect.soft(password).toBe('hunter2') // type-error TS2339 A secret cannot be compared or printed.
  const text: string = password // type-error TS2322 Type 'Secret' is not assignable to type 'string'
  await page.getByLabel('Title').fill(text)
})

test('soft and poll', async ({ page }) => {
  await expect.soft(page.getByTestId('task-count')).toHaveText('2')
  expect.soft(2).toBe(2)
  expect.soft(2).toBe('2') // type-error TS2345 Argument of type 'string' is not assignable to parameter of type 'number'
  await expect.poll(() => 3).toBe(3)
  await expect.poll(async () => 'saved', { timeout: 10_000, intervals: [100, 500] }).toMatch(/saved/)
  await expect.poll(async () => ['smoke']).toContain('smoke')
  await expect.poll(async () => ({ status: 200 })).toEqual({ status: 200 })
  await expect.poll(() => 3).toBe('3') // type-error TS2345 Argument of type 'string' is not assignable to parameter of type 'number'
  await expect.poll(() => 3, { timeout: '5s' }).toBe(3) // type-error TS2322 Type 'string' is not assignable to type 'number'
  await expect.poll(() => page.getByTestId('saved-task')).toBe(undefined) // type-error TS2339 RetestTypeError<"expect.poll() reads values. Pass the locator to expect() instead.">
  await expect.poll(() => {
    throw new Error('never returns')
  }).toBe(1) // type-error TS2339 RetestTypeError<"expect.poll() needs a function that returns a value.">
  await expect.poll(() => 3).toBeVisible() // type-error TS2339 Property 'toBeVisible' does not exist on type 'PollAssertions<number>'
})

test("the options and the matchers of Playwright's checks", async ({ page }) => {
  const field = page.getByLabel('Title')
  await expect(field).toBeVisible({ visible: false })
  await expect(field).toBeEnabled({ enabled: false })
  await expect(field).toBeEditable({ editable: false, timeout: 1000 })
  await expect(field).toBeEmpty()
  await expect(field).not.toBeFocused()
  await expect(field).toBeAttached({ attached: false })
  await expect(field).toBeInViewport({ ratio: 0.5 })
  await expect(field).toHaveText('title', { ignoreCase: true })
  await expect(page.getByRole('listitem')).toContainText(['Milk', /Bread/], { ignoreCase: false })
  await expect(field).toHaveAttribute('required')
  await expect(field).toHaveAttribute('name', /title/, { ignoreCase: true })
  await expect(page.getByRole('listitem')).toHaveClass(['a', /b/])
  await expect(field).toHaveCSS('color', 'rgb(0, 0, 0)')
  await expect(field).toHaveId(/title/)
  await expect(page).toHaveURL(new URLPattern({ pathname: '/tasks/:id' }))
  await expect(page).toHaveURL('/TASKS', { ignoreCase: true })
  await expect(field).toHaveText('x', { useInnerText: true }) // type-error TS2322 useInnerText is not in Retest, which reads the element's text nodes.
  await expect(field).toBeChecked({ indeterminate: true }) // type-error TS2322 toBeChecked({ indeterminate }) is not in Retest.
  await expect(field).toHaveCSS('color', 'red', { pseudo: 'before' }) // type-error TS2322 toHaveCSS(…, { pseudo }) is not in Retest, which reads the element's own style.
  await expect(field).toBeVisible({ visible: 'no' }) // type-error TS2322 Type 'string' is not assignable to type 'boolean
  await expect(field).toHaveRole('heading') // type-error TS2349 toHaveRole is not in Retest. Find the element by its role with getByRole() and check it with toBeVisible().
  await expect(page).toHaveURL((url: URL) => url.pathname === '/tasks') // type-error TS2769 No overload matches this call.
  await expect(page).toHaveURL(new URLPattern({ pathname: '/tasks' }), { ignoreCase: true }) // type-error TS2769 No overload matches this call.
  await expect(field).toBeFocused({ ratio: 1 }) // type-error TS2353 'ratio' does not exist in type 'AssertionOptions'
  await expect(page.getByRole('img', { name: 'Logo' })).toBeLoaded()
  await expect(page.getByRole('img', { name: 'Logo' })).not.toBeLoaded({ timeout: 1000 })
  await expect(page.getByTestId('card-title')).not.toBeMisaligned('top')
  await expect(page.getByText('Alpha')).toBeMisaligned('middle', { with: [page.getByText('Gamma')], timeout: 1000 })
  await expect(page.getByText('Alpha')).toBeMisaligned('diagonal') // type-error TS2345 Argument of type '"diagonal"' is not assignable to parameter of type
  await expect(page.getByText('Alpha')).toBeMisaligned('top', { with: 'Gamma' }) // type-error TS2322 Type 'string' is not assignable to type
  await expect(page).toBeLoaded() // type-error TS2339 Property 'toBeLoaded' does not exist on type 'PageAssertions'
  expect(3).toBeLoaded() // type-error TS2349 This matcher is for locators. Use toBe on a value.
})

test("the value matchers of Playwright's checks", async () => {
  const task = { title: 'Release', done: false }
  expect(2).not.toBe(3)
  expect(task).toStrictEqual({ title: 'Release', done: false })
  expect([task]).toContainEqual({ title: 'Release', done: false })
  expect(new Set(['smoke'])).toContain('smoke')
  expect(task).toMatchObject({ title: 'Release' })
  expect('Release').toHaveLength(7)
  expect(task).toHaveProperty('title', 'Release')
  expect(task).toHaveProperty(['done'])
  expect(task.done).toBeFalsy()
  expect(null).toBeNull()
  expect(3).toBeGreaterThan(2)
  expect(2n).toBeLessThanOrEqual(2n)
  expect(0.1 + 0.2).toBeCloseTo(0.3, 5)
  expect(new Date(0)).toBeInstanceOf(Date)
  expect(() => JSON.parse('{')).toThrow(SyntaxError)
  expect(() => JSON.parse('{')).not.toThrowError(/closed/)
  expect('3').toBeGreaterThan(2) // type-error TS2349 toBeGreaterThan compares numbers.
  expect(3).toHaveLength(1) // type-error TS2349 toHaveLength reads a length
  expect(3).toThrow() // type-error TS2349 toThrow calls a function.
  expect(async () => JSON.parse('{')).toThrow() // type-error TS2349 this one returns a promise
  expect(3).resolves.toBe(3) // type-error TS2339 never a promise
  expect(3).not.not.toBe(3) // type-error TS2339 .not is written once.
  expect(3).toBeFocused() // type-error TS2349 This matcher is for locators. Use toBe on a value.
  await expect.poll(() => 3).toBeTruthy() // type-error TS2339 Property 'toBeTruthy' does not exist on type 'PollAssertions<number>'
  expect(task).toEqual(expect.objectContaining({ title: 'Release' })) // type-error TS2349 Use toMatchObject(), which checks the keys you name
  expect(task.title).toEqual(expect.any(String)) // type-error TS2349 expect.any() is not in Retest.
  expect(task).not.toEqual(expect.not.objectContaining({ done: true })) // type-error TS2339 expect.not is not in Retest.
})

test('requests the page sent', async ({ page }) => {
  await expect(page).toHaveSent({ method: 'POST', url: '/api/cart', body: { id: 'lamp', options: { tags: ['desk'] } } })
  await expect(page).toHaveSent({ method: ['put', 'PATCH'], url: '**/api/cart*', query: { page: '1' }, headers: { 'X-Shop': secret('shopKey') } })
  await expect(page).toHaveSent({ url: /\/api\/orders\/\d+/, body: /lamp/, status: [200, 201], times: 1 }, { timeout: 2000 })
  await expect(page).not.toHaveSent({ method: 'DELETE', url: '/api/cart' })
  await expect(page.context()).toHaveSent({ url: '/help', times: 1 })
  await expect(page.context()).not.toHaveSent({ url: '/api/cart', body: 'hello' })
  await expect(page).toHaveSent({ url: '/api/cart', boddy: { id: 'lamp' } }) // type-error TS2561 Object literal may only specify known properties, but 'boddy' does not exist in type 'SentRequestMatch'. Did you mean to write 'body'?
  await expect(page).toHaveSent({ url: '/api/cart', status: '201' }) // type-error TS2322 Type 'string' is not assignable to type 'number | readonly number[] | undefined'
  await expect(page.context()).toHaveURL('/tasks') // type-error TS2339 Property 'toHaveURL' does not exist on type 'ContextAssertions'
  await expect(page.getByRole('button')).toHaveSent({ url: '/api/cart' }) // type-error TS2551 Property 'toHaveSent' does not exist on type 'LocatorAssertions'. Did you mean 'toHaveText'?
})
