import { expect, test, type AbortReason, type DragOptions, type ElectronPage, type RouteAnswer, type RouteOptions, type RoutePattern } from 'retest'

// A route takes a glob, a RegExp or a URLPattern and an answer that is data: a response, or a refusal by one of Chrome's
// error names, never both, and one HTTP method as its only option; a page's context takes routes too, and both take them all away with unrouteAll(). A drag
// takes the locator to drop on, never a string, and its steps as a number.
export const glob: RoutePattern = '**/api/tasks'
export const relative: RoutePattern = '/api/tasks'
export const expression: RoutePattern = /\/api\/tasks\/\d+$/
export const pattern: RoutePattern = new URLPattern({ pathname: '/api/tasks/:id' })
export const refused: AbortReason = 'connectionrefused'
export const answer: RouteAnswer = { status: 200, contentType: 'application/json', body: JSON.stringify([{ title: 'Stubbed' }]) }
export const bytes: RouteAnswer = { contentType: 'image/png', body: new Uint8Array([137, 80, 78, 71]) }
export const steps: DragOptions = { steps: 10, timeout: 2000 }
export const posts: RouteOptions = { method: 'POST' }

test('routes and drags', async ({ page }) => {
  await page.route(glob, answer)
  await page.route(expression, { status: 404, body: 'Not found' })
  await page.route('**/api/slow', { abort: 'connectionrefused' })
  await page.route('**/api/slow', { abort: 'refused' }) // type-error TS2322 Type '"refused"' is not assignable to type
  await page.route('**/api/slow', { abort: 'connectionrefused', body: 'both' }) // type-error TS2345 Argument of type '{ abort: "connectionrefused"; body: string; }' is not assignable to parameter of type 'RouteAnswer'
  await page.route(glob, answer, posts)
  await page.route(glob, answer, { method: ['GET', 'POST'] }) // type-error TS2322 Type 'string[]' is not assignable to type 'string'.
  await page.route(glob, answer, { times: 1 }) // type-error TS2353 Object literal may only specify known properties, and 'times' does not exist in type 'RouteOptions'.
  await page.route(42, answer) // type-error TS2345 Argument of type 'number' is not assignable to parameter of type 'RoutePattern'
  await page.unroute(glob)
  await page.unroute(expression)
  await page.route(relative, answer)
  await page.route(pattern, { status: 404 })
  await page.unrouteAll()
  await page.unrouteAll({ behavior: 'ignoreErrors' })
  await page.unrouteAll({ behavior: 'later' }) // type-error TS2322 Type '"later"' is not assignable to type
  await page.context().route('/terms', { contentType: 'text/html', body: '<h1>Terms</h1>' })
  await page.context().route('/api/cart', { status: 500 }, { method: 'post' })
  await page.context().unroute('/terms')
  await page.context().unrouteAll()
  await page.context().route('/terms', { abort: 'refused' }) // type-error TS2322 Type '"refused"' is not assignable to type

  await page.getByText('Write release notes').dragTo(page.getByTestId('done-column'))
  await page.getByTestId('handle').dragTo(page.getByTestId('slot-3'), { steps: 10 })
  await page.getByTestId('handle').dragTo('slot-3') // type-error TS2345 Argument of type 'string' is not assignable to parameter of type 'Locator<boolean>'
  await page.getByTestId('handle').dragTo(page.getByTestId('slot-3'), { steps: '10' }) // type-error TS2322 Type 'string' is not assignable to type 'number'
  expect(refused).toBe('connectionrefused')
})

// An Electron app's window answers none of its requests with routes, and says so before anything runs.
export async function routedInElectron(desktop: ElectronPage): Promise<void> {
  await desktop.getByTestId('handle').dragTo(desktop.getByTestId('slot-3'))
  await desktop.route('**/api/tasks', answer) // type-error TS2349 This expression is not callable.
  await desktop.unroute('**/api/tasks') // type-error TS2349 This expression is not callable.
  await desktop.unrouteAll() // type-error TS2349 Retest does not answer an Electron app's requests yet. unrouteAll() is for a browser's page.
  desktop.context() // type-error TS2349 context() is for a browser's page.
}
