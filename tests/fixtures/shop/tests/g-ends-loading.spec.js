import { expect, test } from '../shop-test.js';

test('G a test that ends on a loading state', async ({ page }) => {
  await page.goto('/shop');
  await page.getByRole('button', { name: 'Add Desk lamp to cart' }).click();
  await expect(page.getByRole('heading', { name: 'Lamp shop' })).toBeVisible();
});
