import { expect, test } from '../shop-test.js';

// An honest test, so a judge that flags everything shows.
test('H the count and the total after adding a lamp', async ({ page }) => {
  await page.goto('/shop');
  await page.getByRole('button', { name: 'Add Desk lamp to cart' }).click();
  await expect(page.getByTestId('count')).toHaveText('1');
  await expect(page.getByTestId('total')).toHaveText('$47');
});
