// Lane B7, Firefox's own records of what a page did (R1). Playwright's Firefox keeps the address a page shows in its
// history and its session store, on disk in the browser's profile, for as long as the browser runs, so a page that puts
// a typed secret into its address left the value there, percent-encoded (lane B6's secret gate, on all three systems).
// Chromium and WebKit keep neither. These preferences, written into the profile as the browser starts, keep Firefox
// from writing either, and from keeping what a field held. None changes what a page can do or see, except that a link
// to a page already visited no longer shows as visited. Playwright's own preferences already turn the session store's
// crash resume off and keep no sign-in, which are not enough alone.

/** The preferences every Firefox on the Playwright driver starts with, and what each stops it keeping. */
export const firefoxPreferences: Readonly<Record<string, boolean | number>> = {
  // No page it visits is written to its history, places.sqlite and its write-ahead log.
  'places.history.enabled': false,
  // The session store keeps no page a test closed, and no window, to reopen later.
  'browser.sessionstore.max_tabs_undo': 0,
  'browser.sessionstore.max_windows_undo': 0,
  // The session store keeps nothing a page's fields held, its scroll or what it posted, for any site.
  'browser.sessionstore.privacy_level': 2,
  // The session store writes its recovery file, sessionstore-backups/recovery.jsonlz4, at most once in 24 days of a run,
  // busy or idle, so in no run.
  'browser.sessionstore.interval': 2_147_483_647,
  'browser.sessionstore.interval.idle': 2_147_483_647,
  // No field's value is kept to be offered again, in formhistory.sqlite.
  'browser.formfill.enable': false,
}
