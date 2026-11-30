import type { Page as PlaywrightPage } from 'playwright'
import type { Same } from './support/same.ts'
import { expect, test, type ElectronPage, type Page } from '@rehearsal-labs/retest'

// Lane D9: page.raw() gives Playwright's own Page, typed with Playwright's own declarations, in a test that asks for raw
// access with { raw: true }. An Electron page refuses it in its type, as the run refuses it.
export const rawIsPlaywrights: Same<Awaited<ReturnType<Page['raw']>>, PlaywrightPage> = true

test('reads the cart total', { raw: true }, async ({ page }) => {
  const playwrightPage: PlaywrightPage = await page.raw()
  const total: number = await playwrightPage.evaluate(() => 42)
  expect(total).toBe(42)
  await expect(page.getByRole('heading', { name: 'Cart' })).toBeVisible()
})

export async function fromElectron(desktop: ElectronPage): Promise<void> {
  await desktop.raw() // type-error TS2349 Raw Playwright access is refused in an Electron app: Playwright has no way to share one.
}
