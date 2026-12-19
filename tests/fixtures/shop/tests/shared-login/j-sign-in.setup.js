import { expect, test } from '@playwright/test';

// Playwright's own way to share a login: one test signs in and saves the session for the tests that need it.
test('J signs in for the tests that need it', async ({ page }, { project }) => {
  await page.goto('/login');
  await page.getByLabel('Username').fill('sam');
  await page.getByLabel('Password').fill(process.env.SHOP_PASSWORD ?? '');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByText('Signed in as sam.')).toBeVisible();
  await page.context().storageState({ path: project.metadata.session });
});
