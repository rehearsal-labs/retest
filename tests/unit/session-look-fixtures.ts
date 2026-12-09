import type { LookAnswer, TryAnswer } from '../../src/session/wire.ts'

// Answers of the look and the try as the holder gives them, for the tests of their words through both commands: the
// lamp shop's checkout page as a run kept it, a line that passed, and a click a cookie banner refused.

/** A look at the screen the lamp shop's red test kept, on a driver that reads the page's tree. */
export const keptLook: LookAnswer = {
  session: 's1',
  app: 'shop',
  kept: { runFolder: '/work/shop/.retest/runs/2026-11-29T10-00-00.000Z', file: 'tests/checkout.retest.ts', line: 42 },
  address: 'http://127.0.0.1:4310/checkout',
  title: 'Checkout · Lamp shop',
  tree: {
    state: 'read',
    left: 0,
    lines: [
      { role: 'navigation', name: 'Shop', depth: 0, states: [] },
      { role: 'link', name: 'Products', depth: 1, states: [] },
      { role: 'link', name: 'Cart (3)', depth: 1, states: [] },
      { role: 'alert', name: '', depth: 0, value: 'Card declined', states: [] },
      { role: 'heading', name: 'Checkout', depth: 0, states: ['level=1'] },
      { role: 'text', name: 'Total: $53', depth: 0, states: [] },
      { role: 'text', name: '$53', depth: 1, states: ['testId=total'] },
      { role: 'text', name: 'The bank that issued the card declined it. Try another card, or call the bank.', depth: 0, states: ['testId=card-error'] },
      { role: 'textbox', name: 'Name on card', depth: 0, value: '{{cardholder}}', states: [] },
      { role: 'textbox', name: 'Password', depth: 0, states: [], valueWithheld: 'password' },
      { role: 'checkbox', name: 'I accept the terms of sale', depth: 0, states: ['checked'] },
      { role: 'button', name: 'Pay now', depth: 0, states: [] },
    ],
  },
  dialogs: [],
  console: { state: 'captured', count: 0, errors: [] },
  network: { state: 'captured', count: 0, failed: [] },
  since: 'kept',
}

/** The words of `keptLook`, line by line. */
export const keptLookText: readonly string[] = [
  'Session s1, shop, kept by the run of tests/checkout.retest.ts:42',
  '  page     http://127.0.0.1:4310/checkout  "Checkout · Lamp shop"',
  '  tree     navigation "Shop"',
  '             link "Products"',
  '             link "Cart (3)"',
  '           alert: Card declined',
  '           heading "Checkout" [level=1]',
  '           text "Total: $53"',
  '             text "$53" [testId=total]',
  '           text "The bank that issued the card declined i…" [testId=card-error]',
  '           textbox "Name on card": {{cardholder}}',
  '           textbox "Password" [password]: value withheld',
  '           checkbox "I accept the terms of sale" [checked]',
  '           button "Pay now"',
  '  dialogs  none since the screen was kept',
  '  console  none since the screen was kept',
  '  network  no failed requests since the screen was kept',
]

/** A later look at an opened session whose page's driver reads no tree, as a stand-in browser's: what came since the last look. */
export const noTreeLook: LookAnswer = {
  session: 's2',
  app: 'shop',
  address: 'http://127.0.0.1:4310/checkout',
  title: null,
  tree: { state: 'not-read', reason: "This page's driver reads no tree of the page." },
  dialogs: ['The page showed an alert dialog that says "Saved" between commands. Retest closed it.'],
  console: { state: 'captured', count: 2, errors: [{ text: 'Payment failed: POST /orders answered 500: Something went wrong.', place: 'checkout.js:30' }] },
  network: { state: 'captured', count: 1, failed: [{ method: 'POST', path: '/orders', status: 500 }] },
  since: 'look',
}

/** The words of `noTreeLook`, line by line. */
export const noTreeLookText: readonly string[] = [
  'Session s2, shop',
  '  page     http://127.0.0.1:4310/checkout',
  "  tree     not read. This page's driver reads no tree of the page.",
  '  dialogs  The page showed an alert dialog that says "Saved" between commands.',
  '           Retest closed it.',
  '  console  2 new errors, the first: Payment failed: POST /orders answered 500:',
  '           Something went wrong. (checkout.js:30)',
  '  network  POST /orders 500',
]

/** A check of the alert's text that passed. */
export const passedTry: TryAnswer = {
  session: 's1',
  status: 'passed',
  steps: [{ label: 'expect alert toHaveText', outcome: 'passed', durationMs: 180 }],
  keep: "await expect(page.getByRole('alert')).toHaveText('Card declined')",
  durationMs: 1240,
}

/** The words of `passedTry`, line by line. */
export const passedTryText: readonly string[] = [
  'The line passed in 1.2s.',
  '  expect alert toHaveText               passed',
  'Keep this line in the test:',
  "  await expect(page.getByRole('alert')).toHaveText('Card declined')",
  'A try is not a pass. Only run decides whether the test passes.',
]

/** A click the cookie banner covered, which the runner refused. */
export const refusedTry: TryAnswer = {
  session: 's1',
  status: 'failed',
  steps: [{ label: 'click button "Pay now"', outcome: 'failed', durationMs: 10_004 }],
  failure: {
    class: 'not_actionable',
    message: 'Refused: R7 real-input\nCould not click getByRole(\'button\', { name: \'Pay now\' }): another element, <button class="cookies-choice">, covers its centre.\nClose what covers it first, or check that it belongs there.',
    details: { check: 'hit-target', covering: '<button class="cookies-choice">', rule: 'R7' },
  },
  durationMs: 10_820,
}

/** The words of `refusedTry`, line by line. */
export const refusedTryText: readonly string[] = [
  'The line failed in 10.8s.',
  '  click button "Pay now"                failed after 10.0s',
  'Refused: R7 real-input',
  'Not actionable: Could not click getByRole(\'button\', { name: \'Pay now\' }):',
  'another element, <button class="cookies-choice">, covers its centre.',
  'Close what covers it first, or check that it belongs there.',
  'A line that failed is never one to keep.',
  'A try is not a pass. Only run decides whether the test passes.',
]
