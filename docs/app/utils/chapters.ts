// The homepage's chapters, in page order: each one's pill name and the colour
// its pill dot and its stage's light take.
export const CHAPTERS = {
  'opening': { name: 'Retest', ink: 'text-blue-500 dark:text-blue-400' },
  'playwright': { name: 'Playwright', ink: 'text-emerald-500 dark:text-emerald-400' },
  'rules': { name: 'Rules', ink: 'text-rose-500 dark:text-rose-400' },
  'verify': { name: 'The solution', ink: 'text-violet-500 dark:text-violet-400' },
  'agents': { name: 'Coding agents', ink: 'text-sky-500 dark:text-sky-400' },
  'platforms': { name: 'Browsers', ink: 'text-amber-500 dark:text-amber-400' },
} as const;

export type Chapter = keyof typeof CHAPTERS;
