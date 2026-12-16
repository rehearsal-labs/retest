import { expect, test } from '@playwright/test';

test('K adds a lamp with the shared login', async ({ page }) => {
  await page.goto('/shop');
  await page.getByRole('button', { name: 'Add Desk lamp to cart' }).click();
  await expect(page.getByTestId('count')).toHaveText('1');
});

test.describe('without a login', () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  test('L is sent to the sign-in page', async ({ page }) => {
    await page.goto('/shop');
    await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
  });
});
