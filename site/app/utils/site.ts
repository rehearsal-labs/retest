export const SITE_ORIGIN = 'https://retest.rehearsal.dev';
export const SITE_NAME = 'Retest';
export const SITE_DESCRIPTION = 'Open-source test runner for browsers, iOS simulators, macOS apps and Electron.';

export const RETEST_REPOSITORY_URL = 'https://github.com/rehearsal-labs/retest';
export const RETEST_NPM_URL = 'https://www.npmjs.com/package/@rehearsal-labs/retest';
export const RETEST_LICENCE_URL = `${RETEST_REPOSITORY_URL}/blob/main/LICENSE`;
export const RETEST_ISSUES_URL = `${RETEST_REPOSITORY_URL}/issues`;
export const RETEST_RELEASES_URL = `${RETEST_REPOSITORY_URL}/releases`;
export const MAKER_NAME = 'Rehearsal Labs, Inc.';

export const THEME_COLOURS = { light: '#ffffff', dark: '#040404' } as const;

export function canonicalUrl(path: string): string {
  const trimmed = path.replace(/\/+$/, '');
  return `${SITE_ORIGIN}${trimmed || '/'}`;
}

export function pageTitle(title: string | null | undefined): string {
  if (!title) return SITE_NAME;
  return title.startsWith(SITE_NAME) ? title : `${title} · ${SITE_NAME}`;
}
