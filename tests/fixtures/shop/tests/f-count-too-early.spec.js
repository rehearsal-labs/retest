import { expect, test } from '../shop-test.js';

test('F the count checked as 0 right after the click', async ({ page }) => {
  await page.goto('/shop');
  await page.getByRole('button', { name: 'Add Desk lamp to cart' }).click();
  await expect(page.getByTestId('count')).toHaveText('0');
});
