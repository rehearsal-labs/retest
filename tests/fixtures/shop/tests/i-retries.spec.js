import { expect, test } from '../shop-test.js';

// H in a group that sets its own retries, so each break must be applied on the retry too.
test.describe('retries set in the file', () => {
  test.describe.configure({ retries: 1 });

  test('I the count and the total, with retries', async ({ page }) => {
    await page.goto('/shop');
    await page.getByRole('button', { name: 'Add Desk lamp to cart' }).click();
    await expect(page.getByTestId('count')).toHaveText('1');
    await expect(page.getByTestId('total')).toHaveText('$47');
  });
});
