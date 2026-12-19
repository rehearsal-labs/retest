import { expect, test } from '../shop-test.js';

test('B a misspelt locator checked as hidden', async ({ page }) => {
  await page.goto('/shop');
  await page.getByRole('button', { name: 'Add Desk lamp to cart' }).click();
  await expect(page.getByTestId('cuont')).toBeHidden();
});
