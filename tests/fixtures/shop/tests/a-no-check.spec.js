import { test } from '../shop-test.js';

test('A no check at all', async ({ page }) => {
  await page.goto('/shop');
  await page.getByRole('button', { name: 'Add Desk lamp to cart' }).click();
});
