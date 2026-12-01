import type * as PlaywrightLibrary from 'playwright'
import './dom-names.ts'
import { LaunchError } from '../../browser/contract.ts'
import { errorMessage } from '../../protocol/failures.ts'
import { registerActionEngine } from './actions-world.ts'
import { lookEngineName, lookEngineSource } from './finders-engine.ts'

// The one door to the `playwright` library. Every file of the driver takes Playwright's types from here, and only
// `loadPlaywright` loads the library, so nothing of Playwright runs in a process that does not use the driver.

export type { Browser, BrowserContext, BrowserContextOptions, BrowserServer, BrowserType, Dialog, Download, ElectronApplication, ElementHandle, FileChooser, Frame, Locator, Page, Request } from 'playwright'
// Lane B4: what made-up responses and the console and network records are read from; lane B7: a goto's answer.
export type { ConsoleMessage, JSHandle, Response, Route } from 'playwright'
// Lane G5: the session to Chrome a Chromium page is pictured through while it opens another document (chrome-capture.ts).
export type { CDPSession } from 'playwright'

/** The `playwright` library as Retest loads it. */
export type Playwright = typeof PlaywrightLibrary

/** The exact Playwright release the driver is built and tested against, as package.json pins it. */
export const playwrightVersion = '1.65.1'

let loading: Promise<Playwright> | undefined

/**
 * Loads the library once for the process. Playwright reads `DEBUG` and `PWDEBUG` as it loads, so both are cleaned
 * first: no `pw:` log can print what a test typed, and Playwright's inspector never opens. A library that is not
 * installed fails with a `LaunchError` that says how to install it.
 *
 * @example const { chromium } = await loadPlaywright()
 */
export function loadPlaywright(): Promise<Playwright> {
  loading ??= load()
  return loading
}

async function load(): Promise<Playwright> {
  quietPlaywright(process.env)
  let library: Playwright
  try {
    library = await import('playwright')
  } catch (error) {
    loading = undefined
    throw new LaunchError(`Retest drives browsers through the playwright package, release ${playwrightVersion}, and it could not be loaded: ${errorMessage(error)}. Install it with npm install playwright@${playwrightVersion}.`, { cause: error })
  }
  // The actions lane's selector engine, which Playwright gives a document only when registered before it first
  // queries it, so before any page opens (actions-world.ts).
  await registerActionEngine(library)
  // Every look runs in Playwright's own world through Retest's look engine (finders-engine.ts), which each context of
  // each browser must know from its first page on, so it is registered once, before any browser starts.
  try {
    await library.selectors.register(lookEngineName, lookEngineSource, { contentScript: true })
  } catch (error) {
    throw new LaunchError(`Retest could not register its look engine with Playwright: ${errorMessage(error)}.`, { cause: error })
  }
  return library
}

/**
 * Takes out of an environment what would make Playwright log or pause on its own: every `pw:` entry of `DEBUG`, with
 * `-pw:*` added so no wildcard such as `*` turns them back on, and `PWDEBUG`, which opens Playwright's inspector, lifts
 * its time limits and, as `PWDEBUG=console`, hands every page a `playwright` object. Changes `environment` in place.
 *
 * @example const environment = { DEBUG: 'pw:protocol,app:*' }; quietPlaywright(environment); environment.DEBUG // 'app:*,-pw:*'
 */
export function quietPlaywright(environment: Record<string, string | undefined>): void {
  const debug = environment['DEBUG']
  if (debug !== undefined) {
    const kept = withoutPlaywrightDebug(debug)
    if (kept === undefined) delete environment['DEBUG']
    else environment['DEBUG'] = kept
  }
  delete environment['PWDEBUG']
}

/**
 * `DEBUG` without the entries that name Playwright's own logs, and with `-pw:*` after the rest; nothing at all when
 * only Playwright's entries were there.
 *
 * @example withoutPlaywrightDebug('pw:api,pw:protocol') // undefined
 * @example withoutPlaywrightDebug('*') // '*,-pw:*'
 */
export function withoutPlaywrightDebug(debug: string): string | undefined {
  const kept = debug.split(/[\s,]+/).filter((entry) => entry !== '' && !/^-?pw(?::|\*|$)/.test(entry))
  return kept.length === 0 ? undefined : [...kept, '-pw:*'].join(',')
}
