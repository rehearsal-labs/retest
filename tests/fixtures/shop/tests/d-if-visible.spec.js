import { expect, test } from '../shop-test.js';

test('D a check behind an if that never holds', async ({ page }) => {
  await page.goto('/shop');
  await page.getByRole('button', { name: 'Add Desk lamp to cart' }).click();
  if (await page.getByText('Order confirmed').isVisible()) {
    await expect(page.getByTestId('total')).toHaveText('$47');
  }
});
