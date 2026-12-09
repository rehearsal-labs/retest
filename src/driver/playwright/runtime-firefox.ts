import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

// Firefox's own records of what a page did (R1). Playwright's Firefox keeps the address a page shows in its
// history and its session store, on disk in the browser's profile, for as long as the browser runs, so a page that puts
// a typed secret into its address left the value there, percent-encoded (as measured on all three systems).
// Chromium and WebKit keep neither. These preferences, written into the profile as the browser starts, keep Firefox
// from writing either, from keeping what a field held, and from writing its HTTP cache into the profile. None changes
// what a page can do or see, except that a link to a page already visited no longer shows as visited. Playwright's own
// preferences already turn the session store's crash resume off and keep no sign-in, which are not enough alone.
//
// Two writes no preference stops, both of the windows a test closed, which on Linux and Windows the session store keeps
// one of whatever its limit says. Its first save comes two seconds after the first change in a fresh profile, whatever
// its interval, so the driver makes that change at the launch and waits for that save, before any test opens a page;
// the interval then holds every later save off for the run. And as Firefox quits it writes its session once more, so
// the driver ends it instead of asking it to quit (runtime.ts).

/** The preferences every Firefox on the Playwright driver starts with, and what each stops it keeping. */
export const firefoxPreferences: Readonly<Record<string, boolean | number>> = {
  // No page it visits is written to its history, places.sqlite and its write-ahead log.
  'places.history.enabled': false,
  // The session store keeps no page a test closed, and no window, to reopen later.
  'browser.sessionstore.max_tabs_undo': 0,
  'browser.sessionstore.max_windows_undo': 0,
  // The session store keeps nothing a page's fields held, its scroll or what it posted, for any site.
  'browser.sessionstore.privacy_level': 2,
  // After its first save, the session store writes its recovery file, sessionstore-backups/recovery.jsonlz4, again only
  // 24 days later, busy or idle, so in no run.
  'browser.sessionstore.interval': 2_147_483_647,
  'browser.sessionstore.interval.idle': 2_147_483_647,
  // No field's value is kept to be offered again, in formhistory.sqlite.
  'browser.formfill.enable': false,
  // The HTTP cache keeps what it fetched in memory alone, so no address it fetched is written to cache2 in the profile.
  'browser.cache.disk.enable': false,
}

/**
 * Where a Firefox Playwright started keeps its profile, read from the command line it was started with, or undefined
 * when it was started with none.
 *
 * @example firefoxProfile(['firefox', '-no-remote', '-profile', '/tmp/playwright_firefoxdev_profile-a1', '-juggler-pipe']) // '/tmp/playwright_firefoxdev_profile-a1'
 */
function firefoxProfile(commandLine: readonly string[]): string | undefined {
  const at = commandLine.indexOf('-profile')
  return at === -1 ? undefined : commandLine[at + 1]
}

/** The file Firefox's session store writes while the browser runs, relative to the profile. */
const sessionRecoveryFile: readonly string[] = ['sessionstore-backups', 'recovery.jsonlz4']

/** How long a launch waits for Firefox's first session save, which comes two seconds after the launch's own page. */
export const firstSaveWaitMs: number = 5000

/**
 * Waits up to `waitMs` for the first save of Firefox's session store into the profile `commandLine` names, and says
 * whether it came: the file appears whole, as the store writes it aside and then moves it in place.
 */
export async function firstSessionSave(commandLine: readonly string[], waitMs: number): Promise<boolean> {
  const profile = firefoxProfile(commandLine)
  if (profile === undefined) return false
  const file = join(profile, ...sessionRecoveryFile)
  const end = performance.now() + waitMs
  while (!existsSync(file)) {
    if (performance.now() >= end) return false
    await sleep(50)
  }
  return true
}
