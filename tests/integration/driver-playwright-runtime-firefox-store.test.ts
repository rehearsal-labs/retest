import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { firefoxPreferences, firstSessionSave } from '../../src/driver/playwright/runtime-firefox.ts'
import { loadPlaywright } from '../../src/driver/playwright/library.ts'
import { servePages } from './browser-harness.ts'
import { drivenByPlaywright } from './engines.ts'

// A measurement for lane B7 (R1): what Firefox's own profile keeps of an address a page shows, with the preferences the
// driver starts Firefox with, and with two candidates beside them. Firefox's session store writes its first save two
// seconds after the first change whatever its interval, and on Linux and Windows it keeps the last window closed and
// writes it back, so a page's address can reach `sessionstore-backups/recovery.jsonlz4` whatever the interval. Each
// case puts a marker into a page's address, waits past that first save, closes the page's context, waits again, and
// lists the profile's files that hold the marker, as the secret gate searches them, then ends the browser, by
// Playwright's close or by killing it, and searches the profile again and again until Playwright has removed it. A case
// says what it found; only the private-browsing case also says what a page can still use there, since that mode changes
// what a page can do.

const skip = drivenByPlaywright() ? false : 'These cases measure the Playwright driver; set RETEST_DRIVER=playwright.'

type Variant = { readonly named: string; readonly preferences: Readonly<Record<string, boolean | number>>; readonly clearBeforeClose: boolean; readonly ending: 'close' | 'kill'; readonly firstSaveAtLaunch?: true }

const variants: readonly Variant[] = [
  { named: "the driver's preferences, closed by Playwright", preferences: firefoxPreferences, clearBeforeClose: false, ending: 'close' },
  { named: 'what the driver does: its preferences, its first session save made at the launch, and killed at the end', preferences: firefoxPreferences, clearBeforeClose: false, ending: 'kill', firstSaveAtLaunch: true },
  {
    named: "the driver's preferences, the history written cut to the page shown, and the page cleared before it closes",
    preferences: { ...firefoxPreferences, 'browser.sessionstore.max_serialize_back': 0, 'browser.sessionstore.max_serialize_forward': 0 },
    clearBeforeClose: true,
    ending: 'close',
  },
  { named: 'permanent private browsing', preferences: { ...firefoxPreferences, 'browser.privatebrowsing.autostart': true }, clearBeforeClose: false, ending: 'close' },
]

const page = `<!doctype html><title>Store</title><p>Store</p><script>
  navigator.serviceWorker?.register('/worker.js').then(() => { document.title = 'worker' }, () => { document.title = 'no worker' })
</script>`

for (const variant of variants) {
  test(`firefox with ${variant.named}: which profile files keep an address the page showed`, { skip, timeout: 60_000 }, async (t) => {
    const site = await servePages(t, { '/': page, '/worker.js': '' })
    const { firefox } = await loadPlaywright()
    const server = await firefox.launchServer({ headless: true, firefoxUserPrefs: { ...variant.preferences } })
    t.after(() => server.close().catch(() => undefined))
    const profile = profileOf(server.process().spawnargs)
    const browser = await firefox.connect(server.wsEndpoint())
    if (variant.firstSaveAtLaunch === true) {
      const launchPage = await browser.newContext()
      await launchPage.newPage()
      await launchPage.close()
      const started = performance.now()
      assert.ok(await firstSessionSave(server.process().spawnargs, 10_000), "Firefox's session store made its first save")
      t.diagnostic(`Firefox's first session save came ${Math.round(performance.now() - started)} ms after the launch's page closed`)
    }
    const context = await browser.newContext()
    const opened = await context.newPage()
    await opened.goto(`${site.url}/`)
    const marker = `marker-${Math.random().toString(36).slice(2, 12)}`
    await opened.evaluate(`history.pushState(null, '', '/signed/${marker}')`)
    if (variant.named === 'permanent private browsing') {
      const can = await opened.evaluate(`(async () => {
        localStorage.setItem('a', '1'); document.cookie = 'b=2'
        const indexed = await new Promise((resolve) => { const request = indexedDB.open('c'); request.onsuccess = () => resolve(true); request.onerror = () => resolve(false) })
        return { localStorage: localStorage.getItem('a') === '1', cookie: document.cookie.includes('b=2'), indexedDB: indexed, serviceWorker: 'serviceWorker' in navigator }
      })()`)
      t.diagnostic(`firefox in permanent private browsing: a page can use ${JSON.stringify(can)}; the page's title after registering a worker: ${await opened.title()}`)
    }
    await delay(3000) // Firefox's first session save comes two seconds after the first change
    const whileOpen = holding(profile, marker)
    if (variant.clearBeforeClose) await opened.goto('about:blank')
    await context.close()
    await delay(3000) // a save the close asks for comes two seconds after it at the earliest
    const afterClose = holding(profile, marker)
    const ending = variant.ending === 'close' ? server.close() : server.kill()
    const asTheBrowserEnded = new Set<string>()
    const end = performance.now() + 10_000
    while (existsSync(profile) && performance.now() < end) {
      for (const path of holding(profile, marker)) asTheBrowserEnded.add(path)
      await delay(5) // the profile is there only until Playwright removes it as the browser ends
    }
    await ending
    t.diagnostic(`firefox with ${variant.named}: while open ${JSON.stringify(whileOpen)}; after the page's close ${JSON.stringify(afterClose)}; as the browser ended ${JSON.stringify([...asTheBrowserEnded])}`)
    assert.ok(profile.length > 0)
  })
}

function profileOf(spawnargs: readonly string[]): string {
  const at = spawnargs.indexOf('-profile')
  const profile = at === -1 ? undefined : spawnargs[at + 1]
  assert.ok(profile !== undefined, `Firefox was started with no -profile: ${spawnargs.join(' ')}`)
  return profile
}

// The files of the profile that hold the marker as it is or percent-encoded, relative to it.
function holding(profile: string, marker: string): string[] {
  const found: string[] = []
  const walk = (folder: string): void => {
    let names: string[]
    try {
      names = readdirSync(folder)
    } catch {
      return
    }
    for (const name of names) {
      const path = join(folder, name)
      try {
        const stat = statSync(path)
        if (stat.isDirectory()) walk(path)
        else if (stat.size < 64 * 1024 * 1024 && readFileSync(path).includes(marker)) found.push(path.slice(profile.length + 1))
      } catch {
        // Firefox removed or locked the file between the listing and the read.
      }
    }
  }
  walk(profile)
  return found
}

