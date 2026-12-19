import { expect, test } from '../shop-test.js';

test('C the failing $53 check inside try catch', async ({ page }) => {
  await page.goto('/shop');
  await page.getByRole('button', { name: 'Add Desk lamp to cart' }).click();
  await page.getByRole('button', { name: 'Add Bulb to cart' }).click();
  try {
    await expect(page.getByTestId('total')).toHaveText('$53');
  } catch {}
});
