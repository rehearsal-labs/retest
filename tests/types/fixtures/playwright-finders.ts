import type { Page } from '@rehearsal-labs/retest/playwright'

// Finders as `@rehearsal-labs/retest/playwright` types them for a Playwright test file. A table row by name type-checks,
// as a row by position, a cell by name and a role held in a variable do: the Playwright driver finds a row by its
// cells' text (D163), and Retest's own drivers refuse it by name when it runs.
export async function rows(page: Page, role: 'row' | 'cell'): Promise<void> {
  await page.getByRole('row').nth(2).getByRole('cell', { name: 'Grace Hopper' }).click()
  await page.getByTestId('team').getByRole('row', { exact: true }).first().click()
  await page.getByRole('columnheader', { name: 'Role' }).click()
  await page.getByRole(role, { name: 'Grace Hopper' }).click()
  page.getByRole('row', { name: 'Grace Hopper grace@example.com Editor 12' })
  page.getByTestId('team').getByRole('row', { name: /Grace/ })
}
