import { expect, test } from '@rehearsal-labs/retest'

test('acts and checks nothing', async ({ page }) => {
  await page.goto('/')
  await page.getByTestId('save-task').click()
})

test('checks only a value', async ({ page }) => {
  await page.goto('/')
  await page.getByTestId('save-task').click()
  expect(1).toBe(1)
})

test('checks the page', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('save-task')).toBeVisible()
  expect(1).toBe(1)
})

test('fails a value check and checks nothing on the page', async ({ page }) => {
  await page.goto('/')
  expect(1).toBe(2)
})
