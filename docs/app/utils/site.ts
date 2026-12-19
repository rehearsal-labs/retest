export const SITE_ORIGIN = 'https://retest.rehearsal.dev';
export const SITE_NAME = 'Retest';
export const SITE_DESCRIPTION = 'Retest is an open-source tool that helps developers and AI coding agents verify the effectiveness of their tests.';

export const RETEST_REPOSITORY_URL = 'https://github.com/rehearsal-labs/retest';
export const RETEST_ENTIRE_URL = 'https://entire.io/gh/rehearsal-labs/retest';
export const RETEST_NPM_URL = 'https://www.npmjs.com/package/retest';
export const RETEST_LICENCE_URL = `${RETEST_REPOSITORY_URL}/blob/main/LICENSE`;
export const MAKER_NAME = 'Rehearsal Labs, Inc.';

export type SiteLink = { label: string; to: string };

// Retest's top bar: the guide, the reference and what changed.
export const retestNav: SiteLink[] = [
  { label: 'Guide', to: '/docs/getting-started' },
  { label: 'Reference', to: '/docs/reference/cli' },
  { label: 'Changelog', to: '/docs/changelog' },
];

export const THEME_COLOURS = { light: '#ffffff', dark: '#040404' } as const;

export function canonicalUrl(path: string): string {
  const trimmed = path.replace(/\/+$/, '');
  return `${SITE_ORIGIN}${trimmed || '/'}`;
}

export function pageTitle(title: string | null | undefined): string {
  if (!title) return SITE_NAME;
  return title.startsWith(SITE_NAME) ? title : `${title} · ${SITE_NAME}`;
}
