import type { Same } from './support/same.ts'
import { expect, test, type Dialog, type DialogType, type Download, type ElectronPage, type FileChooser, type Page } from '@rehearsal-labs/retest'

// page.dialog() gives a Dialog, whose kind is one of four; accept() takes a prompt's text and nothing else. page.popup()
// gives a Page, with the same touch screen as the page that opened it. Each takes a function that returns the action's
// promise. An Electron page's popup() gives another Electron page, which has no address to go to either.
export const kinds: Same<DialogType, 'alert' | 'confirm' | 'prompt' | 'beforeunload'> = true

test('a dialog and a popup', async ({ page }) => {
  const dialog: Dialog = await page.dialog(() => page.getByRole('button', { name: 'Delete' }).click())
  const kind: DialogType = dialog.type
  const text: string = dialog.message
  const answer: string = dialog.defaultValue
  await dialog.accept()
  await dialog.accept('Ada')
  await dialog.dismiss()
  await dialog.accept(1) // type-error TS2345 Argument of type 'number' is not assignable to parameter of type 'string'
  await dialog.dismiss('No') // type-error TS2554 Expected 0 arguments, but got 1.
  const popup: Page = await page.popup(() => page.getByRole('link', { name: 'Terms' }).click(), { timeout: 2000 })
  await popup.getByLabel('Email').fill('alice@example.com')
  const second: Dialog = await popup.dialog(() => popup.close())
  await second.accept()
  await page.dialog(() => undefined) // type-error TS2322 Type 'undefined' is not assignable to type 'Promise<unknown>'
  await page.popup('/terms') // type-error TS2345 Argument of type 'string' is not assignable to parameter of type '() => Promise<unknown>'
  await page.dialog(() => page.goto('/'), { wait: true }) // type-error TS2353 Object literal may only specify known properties, and 'wait' does not exist in type 'CallOptions'
  expect([kind, text, answer]).toContain(kind)
})

// page.waitForEvent() is set up before its action and gives what the wrapping forms give: a Dialog, a Page, a FileChooser
// or a Download. It waits for those four alone and takes no predicate. The page's listeners are refused by name.
test('waits set up before their action', async ({ page }) => {
  const shown = page.waitForEvent('dialog')
  const deleting = page.getByRole('button', { name: 'Delete' }).click()
  const dialog: Dialog = await shown
  await dialog.accept()
  await deleting
  const opened: Page = await page.waitForEvent('popup', { timeout: 2000 })
  const chooser: FileChooser = await page.waitForEvent('filechooser')
  const download: Download = await page.waitForEvent('download')
  await chooser.setFiles('./report.pdf')
  await opened.close()
  await page.waitForEvent('request') // type-error TS2769 No overload matches this call.
  await page.waitForEvent('dialog', () => true) // type-error TS2769 No overload matches this call.
  await page.waitForEvent('popup', { predicate: () => true }) // type-error TS2769 No overload matches this call.
  page.on('dialog', () => undefined) // type-error TS2345 page.on() is refused under R8. Wait for one event with page.waitForEvent(). Raw Playwright access has page.on(): give the test { raw: true } and call page.raw().
  page.once('popup', () => undefined) // type-error TS2345 page.once() is refused under R8.
  expect(download.suggestedFilename).toBe('tasks.csv')
})

export async function openedFromElectron(desktop: ElectronPage): Promise<void> {
  const window: ElectronPage = await desktop.waitForEvent('popup')
  await window.close()
  const dialog: Dialog = await desktop.dialog(() => desktop.getByRole('button', { name: 'Quit' }).click())
  await dialog.dismiss()
  const settings: ElectronPage = await desktop.popup(() => desktop.getByRole('button', { name: 'Settings' }).click(), { timeout: 2000 })
  await settings.getByLabel('Dark mode').check()
  const help: ElectronPage = await settings.popup(() => settings.getByRole('link', { name: 'Help' }).click())
  await help.close()
  await settings.goto('/settings') // type-error TS2349 An Electron app has no address. Its page is the first window the app opens.
  const browserPage: Page = await desktop.popup(() => desktop.getByRole('link').click()) // type-error TS2739 Type 'ElectronPage' is missing the following properties from type 'Page<boolean>': mouse, clock, request
  await desktop.popup('/terms') // type-error TS2345 Argument of type 'string' is not assignable to parameter of type '() => Promise<unknown>'
  await expect(browserPage).toHaveTitle('Terms')
}
