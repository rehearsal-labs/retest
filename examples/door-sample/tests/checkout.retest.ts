import { expect, test } from '@rehearsal-labs/retest'

test('pays for a cart', async ({ page }) => {
  await test.step('open the shop', async () => {
    await page.goto('/')
    await expect(page.getByRole('heading', { name: 'Lamps and bulbs' })).toBeVisible()
  })

  await test.step('add a desk lamp and a bulb', async () => {
    await page.getByRole('button', { name: 'Add Desk lamp to cart' }).click()
    await expect(page.getByRole('link', { name: 'Cart (1)' })).toBeVisible()
    await page.getByRole('button', { name: 'Add Bulb to cart' }).click()
    await expect(page.getByRole('link', { name: 'Cart (2)' })).toBeVisible()
  })

  await test.step('take a second bulb', async () => {
    await page.getByRole('link', { name: 'Cart (2)' }).click()
    await page.getByRole('button', { name: 'One more Bulb' }).click()
    await expect(page.getByTestId('cart-total')).toHaveText('$47.50')
  })

  await test.step('fill in the payment', async () => {
    await page.getByRole('link', { name: 'Check out' }).click()
    await expect(page.getByRole('heading', { name: 'Checkout' })).toBeVisible()
    await page.getByLabel('Name on card').fill('Ada Lovelace')
    await page.getByLabel('Card number').fill('4242 4242 4242 4242')
    await page.getByLabel('I accept the terms of sale').check()
  })

  await test.step('close the cookie banner', async () => {
    const cookies = page.getByRole('region', { name: 'Cookies' })
    await expect(cookies).toBeVisible()
    await page.getByRole('button', { name: 'Only necessary cookies' }).click()
    await expect(cookies).toBeHidden()
  })

  await test.step('pay', async () => {
    await page.getByRole('button', { name: 'Pay now' }).click()
  })

  await test.step('see the paid order', async () => {
    await expect(page.getByTestId('notice')).toHaveText(/^Order #\d+ is paid\.$/)
    await expect(page.getByTestId('order-total')).toHaveText('Paid $47.50')
  })
})
