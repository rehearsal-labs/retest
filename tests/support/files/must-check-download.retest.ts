import { readFile } from 'node:fs/promises'
import { expect, test } from '@rehearsal-labs/retest'

test('checks the downloaded file', async ({ page }) => {
  await page.goto('/')
  const download = await page.download(() => page.getByTestId('receipt-link').click())
  expect(download.suggestedFilename).toBe('receipt.txt')
  expect(await readFile(await download.path(), 'utf8')).toContain('Total')
})

test('downloads a file and checks nothing after it', async ({ page }) => {
  await page.goto('/')
  await page.download(() => page.getByTestId('receipt-link').click())
})

test('checks a value only before the download', async ({ page }) => {
  await page.goto('/')
  expect(1).toBe(1)
  await page.download(() => page.getByTestId('receipt-link').click())
})
