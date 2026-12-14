import { test } from '../shop-test.js';

// Kills the shop for the rest of the run, so it runs alone.
test('E the shop killed in the middle', async ({ page }) => {
  await page.goto('/shop');
  await page.getByRole('button', { name: 'Add Desk lamp to cart' }).click();
  process.kill(Number(process.env.SHOP_PID), 'SIGKILL');
  await page.getByRole('button', { name: 'Add Bulb to cart' }).click();
});
