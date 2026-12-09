// Firefox's own records of what a page did (R1). Playwright's Firefox keeps its pages' addresses in its history and its
// session store, in its profile, so a page that put a typed secret into its address left it on disk. These preferences,
// written into the profile at the launch, keep its history, its closed pages, its fields' values and its HTTP cache out
// of the profile. None changes what a page can do, except that a visited link no longer shows as visited. The session
// store still saves once, about two seconds after the launch, which on Linux and Windows can hold a window a test closed
// by then. The profile is a temporary folder the close removes. As Firefox quits it saves its session again, so the
// driver ends it instead of asking it to quit (runtime.ts).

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
