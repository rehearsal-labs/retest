export const SITE_ORIGIN = 'https://retest.rehearsal.dev';
export const SITE_NAME = 'Retest';
export const SITE_DESCRIPTION = 'Open-source test runner for browsers, iOS simulators, macOS apps and Electron.';

export const RETEST_REPOSITORY_URL = 'https://github.com/rehearsal-labs/retest';
export const RETEST_ENTIRE_URL = 'https://entire.io/gh/rehearsal-labs/retest';
export const RETEST_NPM_URL = 'https://www.npmjs.com/package/@rehearsal-labs/retest';
export const RETEST_LICENCE_URL = `${RETEST_REPOSITORY_URL}/blob/main/LICENSE`;
export const MAKER_NAME = 'Rehearsal Labs, Inc.';

/** The benchmark Retest's speed is measured with, in its repository. */
export const RETEST_BENCHMARK_URL = `${RETEST_REPOSITORY_URL}/tree/main/benchmarks`;

/**
 * Retest's speed as that benchmark last measured it, each the median of five
 * runs: one test from launch to exit, twenty tests on an app that answers at
 * once, and twenty tests on one that waits for its API, on the machine and the
 * day named here. The speed card's words and bars are read from this one value,
 * so a new measurement changes this and nothing else. No other number on the
 * page is taken from it.
 */
export const RETEST_SPEED = {
  oneTest: '1.2 s',
  twentyTests: '6.2 s',
  twentyTestsWaiting: '12.8 s',
  measuredOn: '15 October 2026',
  machine: 'Apple M4 Max',
} as const;

/** A duration as RETEST_SPEED writes one, '1.1 s' or '850 ms', in milliseconds. */
export function durationMs(text: string): number {
  const value = Number.parseFloat(text);
  return text.trim().endsWith('ms') ? value : value * 1000;
}

/** The repository as GitHub's API describes it, read for its star count. */
export const RETEST_REPOSITORY_API_URL = 'https://api.github.com/repos/rehearsal-labs/retest';

export type SiteLink = { label: string; to: string };

// Retest's top bar: its docs, the reference and what changed.
export const retestNav: SiteLink[] = [
  { label: 'Docs', to: '/docs' },
  { label: 'Reference', to: '/docs/reference/test-api' },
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
