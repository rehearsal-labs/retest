// Each test starts signed in with an empty cart. The sign-in goes from the worker straight to the shop,
// so the browser never sees it.
import { test as base } from '@playwright/test';

export { expect } from '@playwright/test';

export const test = base.extend({
  storageState: async ({ baseURL }, use) => {
    const form = new URLSearchParams({ username: 'sam', password: process.env.SHOP_PASSWORD ?? '' });
    const answer = await fetch(`${baseURL}/login`, { method: 'POST', body: form, redirect: 'manual' });
    const session = /session=([\w-]+)/.exec(answer.headers.get('set-cookie') ?? '')?.[1];
    if (!session) throw new Error('The shop did not sign in.');
    const cookie = { name: 'session', value: session, domain: '127.0.0.1', path: '/', expires: -1, httpOnly: true, secure: false, sameSite: 'Lax' };
    await use({ cookies: [cookie], origins: [] });
  },
});
