import { expect, secret, test, type ElectronPage } from '@rehearsal-labs/retest'

// Part 4 of 0.7: page.mouse, page.clock and page.request take Playwright's own arguments, and the page and locator reads
// Retest had refused. A secret goes in a request's headers, form or query parameters, and an Electron app's page has
// none of the three calls. The context's cookies and storage, and the page's local and session storage, take no secret.

test('moves and presses the mouse at points, and turns its wheel', async ({ page }) => {
  await page.mouse.move(10, 20, { steps: 5 })
  await page.mouse.down({ button: 'left' })
  await page.mouse.up()
  await page.mouse.click(10, 20, { button: 'right', clickCount: 1, delay: 10 })
  await page.mouse.dblclick(10, 20)
  await page.mouse.wheel(0, 300)
  await page.mouse.click('10', 20) // type-error TS2345 Argument of type 'string' is not assignable to parameter of type 'number'.
})

test('installs the clock and runs it forward', async ({ page }) => {
  await page.clock.install({ time: new Date('2026-01-01T09:00:00') })
  await page.clock.fastForward('01:00')
  await page.clock.runFor(1000)
  await page.clock.pauseAt(Date.now())
  await page.clock.setFixedTime('2026-01-02T09:00:00')
  await page.clock.setSystemTime(new Date())
  await page.clock.resume()
  await page.clock.runFor() // type-error TS2554 Expected 1 arguments, but got 0.
})

test('sends requests with a secret in a header and reads the response', async ({ page }) => {
  const created = await page.request.post('/api/tasks', { data: { title: 'Milk' }, headers: { Authorization: secret('apiToken') }, timeout: 5000 })
  const ok: boolean = created.ok()
  const status: number = created.status()
  const body: string = await created.text()
  expect({ ok, status, body }).toBeTruthy()
  await page.context().request.get('/api/tasks', { params: { done: 'false' } })
  await page.request.fetch('/api/tasks', { method: 'PATCH', form: { title: 'Bread' } })
  await created.body() // type-error TS2339 Property 'body' does not exist on type
  created.headersArray() // type-error TS2339 Property 'headersArray' does not exist on type
  await page.request.get('/api/tasks', { ignoreHTTPSErrors: true }) // type-error TS2353 Object literal may only specify known properties, and 'ignoreHTTPSErrors' does not exist in type 'ApiRequestOptions'.
})

test('reads values by selector and by locator', async ({ page }) => {
  const heading: string = await page.textContent('h1')
  const href: string | null = await page.getAttribute('a.docs', 'href')
  const hidden: boolean = await page.isHidden('#spinner')
  const editable: boolean = await page.getByLabel('Title').isEditable()
  const disabled: boolean = await page.getByRole('button', { name: 'Save' }).isDisabled()
  const texts: string[] = await page.getByRole('listitem').allInnerTexts()
  expect({ heading, href, hidden, editable, disabled, texts }).toBeTruthy()
})

test('reads and sets cookies and storage', async ({ page }) => {
  await page.context().addCookies([{ name: 'consent', value: 'yes', url: 'http://127.0.0.1:4173' }])
  const names: string[] = (await page.context().cookies()).map((cookie) => cookie.name)
  await page.context().clearCookies({ name: /^cons/ })
  const state = await page.context().storageState({ path: 'state.json' })
  await page.context().setStorageState(state)
  await page.localStorage.setItem('theme', 'dark')
  const theme: string | null = await page.sessionStorage.getItem('theme')
  expect({ names, theme }).toBeTruthy()
  await page.localStorage.setItem('token', secret('apiToken')) // type-error TS2345 Argument of type 'Secret' is not assignable to parameter of type 'string'.
})

export async function electronHasNoCalls(desktop: ElectronPage): Promise<void> {
  await desktop.mouse.click(1, 1) // type-error TS2339 Property 'click' does not exist on type 'RetestTypeError<"Retest does not support page.mouse in an Electron app yet. Click an element with a locator's click().">'.
  await desktop.localStorage.getItem('theme') // type-error TS2339 Property 'getItem' does not exist on type 'RetestTypeError<"Retest does not support page.localStorage in an Electron app yet. Use page.localStorage on a browser's page.">'.
}
