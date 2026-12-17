// Retest's own test project: the lamp shop and nine tests, A to I, in three browsers, and J to L, which share a login.
// Playwright starts a new shop for each run with a new random password. E stops the shop, so it runs alone:
//   the eight:  playwright test --project=chromium --grep-invert "shop killed"
//   E:          playwright test --project=chromium --grep "shop killed"
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { defineConfig } from '@playwright/test';

// The workers load this file again and keep what the runner set.
process.env.SHOP_PORT ||= '4411';
process.env.SHOP_PASSWORD ||= randomBytes(12).toString('hex');
// The runner owns the directory. All workers in this invocation read the same session.
if (!process.env.RETEST_SHOP_SESSION_DIR) {
  const directory = mkdtempSync(path.join(tmpdir(), 'retest-shop-'));
  process.env.RETEST_SHOP_SESSION_DIR = directory;
  process.once('exit', () => rmSync(directory, { recursive: true, force: true }));
}
const session = path.join(process.env.RETEST_SHOP_SESSION_DIR, 'session.json');
const testIgnore = '**/shared-login/**';

export default defineConfig({
  testDir: './tests',
  // Outside the repository, so a run leaves no files in it.
  outputDir: path.join(tmpdir(), 'retest-shop-results'),
  use: { baseURL: `http://127.0.0.1:${process.env.SHOP_PORT}` },
  // The shop prints its pid; Playwright puts it in SHOP_PID for the workers.
  webServer: {
    command: 'node shop.js',
    wait: { stdout: /shop pid (?<shop_pid>\d+)/ },
    env: { SHOP_PORT: process.env.SHOP_PORT, SHOP_PASSWORD: process.env.SHOP_PASSWORD },
  },
  projects: [
    { name: 'chromium', testIgnore, use: { browserName: 'chromium' } },
    { name: 'firefox', testIgnore, use: { browserName: 'firefox' } },
    { name: 'webkit', testIgnore, use: { browserName: 'webkit' } },
    { name: 'sign-in', testMatch: '**/*.setup.js', metadata: { session } },
    { name: 'signed-in', testMatch: '**/shared-login/*.spec.js', dependencies: ['sign-in'], use: { storageState: session } },
  ],
});
