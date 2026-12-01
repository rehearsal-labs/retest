import type { PageCommand } from '../../src/protocol/commands.ts'
import type { FrameRecipe, LocatorRecipe } from '../../src/protocol/locator.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { scopedRecipe } from '../../src/api/locator-recipes.ts'
import { commandLocators } from '../../src/protocol/commands.ts'
import { describeEmptyStep, describeLocator, framePathOf, locatorProblem, locatorRecipeSchema, locatorSteps, sameFramePath } from '../../src/protocol/locator.ts'
import { parse } from '../../src/protocol/schema.ts'

const payment: FrameRecipe = { by: 'css', selector: 'iframe[title="Secure payment"]' }
const card: LocatorRecipe = { by: 'label', text: 'Card number', frame: [payment] }

test('a locator in a frame is written with each frame on its path, and one without a frame as before', () => {
  assert.equal(describeLocator(card), `frame(locator('iframe[title="Secure payment"]')).getByLabel('Card number')`)
  const nested: LocatorRecipe = { by: 'role', role: 'button', name: 'Add', pick: 'last', within: [{ by: 'testId', value: 'notes' }], frame: [{ by: 'testId', value: 'order', within: [{ by: 'css', selector: 'main' }] }, { by: 'css', selector: 'iframe', pick: 1 }] }
  assert.equal(describeLocator(nested), "frame(locator('main').getByTestId('order')).frame(locator('iframe').nth(1)).getByTestId('notes').getByRole('button', { name: 'Add' }).last()")
  assert.equal(describeLocator({ by: 'label', text: 'Card number' }), "getByLabel('Card number')")
  assert.equal(describeLocator({ ...card, dialect: 'playwright', exact: true }), `frame(locator('iframe[title="Secure payment"]')).getByLabel('Card number', { exact: true })`)
})

test('a frame whose element is not there is named, with the step of its own locator that kept nothing', () => {
  assert.equal(describeEmptyStep(card, { frame: 0, step: 0, matched: 0 }), `frame(locator('iframe[title="Secure payment"]')) found no frame.`)
  const scoped: LocatorRecipe = { by: 'text', text: 'Paid', frame: [{ by: 'css', selector: 'iframe', within: [{ by: 'testId', value: 'checkout' }] }] }
  assert.equal(describeEmptyStep(scoped, { frame: 0, step: 0, matched: 0 }), "frame(getByTestId('checkout').locator('iframe')) found no frame. getByTestId('checkout') matched no element.")
  const picked: LocatorRecipe = { by: 'text', text: 'Paid', frame: [payment, { by: 'css', selector: 'iframe', pick: 3 }] }
  assert.equal(describeEmptyStep(picked, { frame: 1, step: 0, matched: 2 }), `frame(locator('iframe[title="Secure payment"]')).frame(locator('iframe').nth(3)) found no frame. locator('iframe') matched 2 elements, and nth(3) keeps none of them.`)
  assert.equal(describeEmptyStep(card, { step: 0, matched: 0 }), undefined, 'the element of a frame that is there is said by the locator itself')
})

test('a frame path is the frames before an element, then the element itself, without rules of its own', () => {
  const element: LocatorRecipe = { by: 'css', selector: 'iframe', dialect: 'playwright', frame: [payment] }
  assert.deepEqual(framePathOf(element), [payment, { by: 'css', selector: 'iframe' }])
  assert.deepEqual(locatorSteps(card), [{ by: 'label', text: 'Card number' }], 'a frame path is no step of the locator')
  assert.equal(sameFramePath(undefined, []), true)
  assert.equal(sameFramePath([payment], [{ ...payment }]), true)
  assert.equal(sameFramePath([payment], undefined), false)
})

test('a recipe with a frame path is read and written whole, and a frame takes no frame or rules of its own', () => {
  assert.equal(parse(locatorRecipeSchema, card).ok, true)
  assert.equal(parse(locatorRecipeSchema, { ...card, frame: [{ ...payment, frame: [payment] }] }).ok, false)
  assert.equal(parse(locatorRecipeSchema, { ...card, frame: [{ ...payment, dialect: 'playwright' }] }).ok, false)
})

test('what the page cannot be asked is refused in a frame’s own locator too', () => {
  assert.equal(locatorProblem({ ...card, frame: [{ by: 'css', selector: '//iframe' }] })?.class, 'usage')
  assert.equal(locatorProblem({ ...card, frame: [{ by: 'text', text: { pattern: '(', flags: '' } }] })?.class, 'usage')
  assert.equal(locatorProblem(card), undefined)
})

test('a finder on a locator in a frame stays in that frame', () => {
  assert.deepEqual(scopedRecipe(card, { by: 'role', role: 'button' }), { by: 'role', role: 'button', within: [{ by: 'label', text: 'Card number' }], frame: [payment] })
  assert.deepEqual(scopedRecipe({ by: 'testId', value: 'form' }, { by: 'role', role: 'button' }), { by: 'role', role: 'button', within: [{ by: 'testId', value: 'form' }] })
})

test("a command's locators include the element of each frame they are in, which the parent checks as it checks the rest", () => {
  const command: PageCommand = { kind: 'observeLayout', locator: card, other: { by: 'testId', value: 'total' } }
  assert.deepEqual(commandLocators(command), [payment, card, { by: 'testId', value: 'total' }])
})
