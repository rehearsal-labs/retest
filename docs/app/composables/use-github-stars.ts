import type { ComputedRef } from 'vue';

// Retest's star count on GitHub, for the star button in its top bar and its
// opening. The prerendered page carries the count the build read, put in the
// payload by the page's route middleware, and the browser asks again once the
// page has mounted, so a visitor sees today's number. A failed read keeps the
// last good count; with none at all the button shows no number.
//
// The build's read happens in route middleware rather than in useAsyncData:
// a component that waits on the server and not in the browser numbers Vue's
// ids differently on each side in production, and the tabs on the page take
// their ids from Vue.

/** The count itself, kept in the payload so the browser first draws what the build drew. */
const STARS_KEY = 'retest-github-stars';

/** Whether this visit has asked GitHub yet: the top bar and the opening share one request. */
const ASKED_KEY = 'retest-github-stars-asked';

/** How long a read may take before the count the page already has stands. */
const READ_TIMEOUT_MS = 5000;

// 5 reads "5" and 1234 reads "1.2K", the way GitHub shortens a count.
const COMPACT = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });

type Repository = { stargazers_count?: unknown };

async function readStars(): Promise<number | null> {
  try {
    const repository = await $fetch<Repository>(RETEST_REPOSITORY_API_URL, {
      headers: { accept: 'application/vnd.github+json' },
      timeout: READ_TIMEOUT_MS,
      // One ask per visit: a refused read keeps the count the page has.
      retry: 0,
    });
    const count = repository.stargazers_count;
    return typeof count === 'number' && Number.isInteger(count) && count >= 0 ? count : null;
  }
  catch {
    return null;
  }
}

// Every page the build writes under the Retest layout shows the count, and
// GitHub answers sixty unsigned requests an hour, so the server asks once and
// each page reuses the answer.
let serverRead: Promise<number | null> | undefined;

/** Route middleware for a page that shows the count. On the server it puts the build's count in the payload. */
export async function prefetchGithubStars(): Promise<void> {
  if (import.meta.client) return;
  // Taken before the wait, while the Nuxt instance is still the current one.
  const stars = useState<number | null>(STARS_KEY, () => null);
  serverRead ??= readStars();
  const count = await serverRead;
  if (count !== null) stars.value = count;
}

/** The count as the button shows it, or null while there has never been one. */
export function useGithubStars(): ComputedRef<string | null> {
  const stars = useState<number | null>(STARS_KEY, () => null);
  const asked = useState(ASKED_KEY, () => false);

  onMounted(async () => {
    if (asked.value) return;
    asked.value = true;
    const count = await readStars();
    if (count !== null) stars.value = count;
  });

  return computed(() => (stars.value === null ? null : COMPACT.format(stars.value)));
}
