import type { AgentTarget } from '../agent/targets.ts'
import type { WebEngine } from '../browser/contract.ts'
import type { LoadedConfig, LoadedTarget, LoadedWebTarget } from '../config/loaded.ts'
import type { Failure } from '../protocol/failures.ts'
import type { OpenArgs } from './wire.ts'
import { findFirefoxExecutable } from '../browser/firefox/executable.ts'
import { webKitBuildPath } from '../browser/webkit/build.ts'
import { webDriverChoice } from '../driver/choice.ts'
import { errorMessage } from '../protocol/failures.ts'
import { findTargetExecutable } from '../runner/target-executable.ts'
import { listWords } from '../shared/list-words.ts'
import { refusal } from './wire.ts'

// From a loaded config to the browsers a holder's agent host runs, and from an open's app and target to one of them.
// Each web target of each app is found the way a run finds it. One whose browser cannot be found keeps its failure,
// which only an open that picks it gets.

/** A web target as the agent host runs it, or why its browser could not be found. */
export type FoundTarget = { readonly ok: true; readonly target: AgentTarget } | { readonly ok: false; readonly failure: Failure }

/** Finds the browser of one app's web target. */
export type FindTarget = (app: string, target: LoadedWebTarget) => Promise<FoundTarget>

/**
 * The config's web targets as an agent host takes them, by names of the host's own (`t1`, `t2`, in the config's
 * order), what each app's target is called there, and the failure of each target whose browser was not found.
 */
export type HostTargets = {
  readonly targets: Readonly<Record<string, AgentTarget>>
  readonly names: ReadonlyMap<string, string>
  readonly problems: ReadonlyMap<string, Failure>
}

/** The app, target and host target an open runs on, its engine and the app's base URL; or why none. */
export type ChosenTarget =
  | { readonly ok: true; readonly app: string; readonly target: string; readonly hostTarget: string; readonly engine: WebEngine; readonly baseUrl: string | undefined; readonly viewport?: { readonly width: number; readonly height: number } }
  | { readonly ok: false; readonly failure: Failure }

/**
 * Finds the browser of every web target of the config, the way a run finds it.
 *
 * @example const targets = await hostTargets(config, findWebTarget)
 */
export async function hostTargets(config: LoadedConfig, find: FindTarget): Promise<HostTargets> {
  const targets: Record<string, AgentTarget> = {}
  const names = new Map<string, string>()
  const problems = new Map<string, Failure>()
  for (const [appName, app] of config.apps) {
    for (const [targetName, target] of app.targets) {
      if (!isWebTarget(target)) continue
      const key = targetKey(appName, targetName)
      const found = await find(appName, target)
      if (!found.ok) {
        problems.set(key, found.failure)
        continue
      }
      const hostName = `t${names.size + 1}`
      targets[hostName] = found.target
      names.set(key, hostName)
    }
  }
  return { targets, names, problems }
}

/**
 * The target an open runs on: the app it names, or the config's default app; the target it names, or the app's first
 * web target in the config's order. Each way it can fail is refused by name.
 *
 * @example chooseTarget(config, targets, { app: 'web' })
 */
export function chooseTarget(config: LoadedConfig, targets: HostTargets, asked: OpenArgs): ChosenTarget {
  const apps = [...config.apps.keys()]
  const appName = asked.app ?? config.defaultApp
  if (appName === undefined) return { ok: false, failure: refusal('usage', `Name the app to open: the config has ${listWords(apps, 'and')}, and no default app.`, 'which-app') }
  const app = config.apps.get(appName)
  if (app === undefined) return { ok: false, failure: refusal('usage', `The config has no app ${JSON.stringify(appName)}. It has ${listWords(apps, 'and')}.`, 'unknown-app', { app: appName }) }
  const named = asked.target
  const entry = named === undefined ? [...app.targets].find(([, target]) => isWebTarget(target)) : [named, app.targets.get(named)] as const
  if (entry === undefined) {
    return { ok: false, failure: refusal('unsupported', `The app ${appName} has no browser target, and a session through the session holder runs in a browser.`, 'no-web-target', { app: appName }) }
  }
  const [targetName, target] = entry
  if (target === undefined) {
    const known = [...app.targets.keys()]
    return { ok: false, failure: refusal('usage', `The app ${appName} has no target ${JSON.stringify(targetName)}. It has ${listWords(known, 'and')}.`, 'unknown-target', { app: appName, target: targetName }) }
  }
  if (!isWebTarget(target)) {
    return { ok: false, failure: refusal('unsupported', `The target ${targetName} of the app ${appName} is not a browser, and a session through the session holder runs in a browser.`, 'not-a-browser', { app: appName, target: targetName }) }
  }
  const viewport = windowOnly(target.emulate)
  if (target.emulate !== undefined && viewport === undefined) {
    return { ok: false, failure: refusal('unsupported', `The target ${targetName} of the app ${appName} emulates a device, and a session through the session holder can only set its window's size. Name a target that emulates no device.`, 'emulation', { app: appName, target: targetName }) }
  }
  if (target.proxy !== undefined) {
    return { ok: false, failure: refusal('unsupported', `The target ${targetName} of the app ${appName} goes through a proxy, and a session through the session holder cannot use one yet. Name a target with no proxy.`, 'proxy', { app: appName, target: targetName }) }
  }
  const key = targetKey(appName, targetName)
  const problem = targets.problems.get(key)
  if (problem !== undefined) return { ok: false, failure: problem }
  const hostTarget = targets.names.get(key)
  if (hostTarget === undefined) return { ok: false, failure: refusal('setup_failed', `The browser of the target ${targetName} of the app ${appName} was not found.`, 'no-web-target', { app: appName, target: targetName }) }
  return { ok: true, app: appName, target: targetName, hostTarget, engine: engineOf(target), baseUrl: app.baseUrl, ...(viewport === undefined ? {} : { viewport }) }
}

// A target's emulation when it is only a window's size, as a config's `viewport` gives it: one pixel to a CSS pixel, no
// touch, not a phone, the browser's own user agent. Undefined for a device or any other emulation.
function windowOnly(emulate: LoadedWebTarget['emulate']): { readonly width: number; readonly height: number } | undefined {
  if (emulate === undefined || typeof emulate === 'string') return undefined
  const plain = emulate.deviceScaleFactor === 1 && !emulate.touch && !emulate.isMobile && emulate.userAgent === undefined
  return plain ? { width: emulate.viewport.width, height: emulate.viewport.height } : undefined
}

/**
 * Finds a web target's browser as a run does: Chromium, Chrome and Edge through the runner's own lookup; on Retest's
 * own drivers, Firefox from its path, Retest's cache or the system install, and WebKit from its path or
 * `RETEST_WEBKIT_BUILD`; with RETEST_DRIVER=playwright, Firefox and WebKit from the path the target names, or
 * Playwright's own build of the engine, as the browser pool starts them there.
 *
 * @example await findWebTarget('web', { name: 'chromium', browser: 'chromium', headless: true })
 */
export async function findWebTarget(app: string, target: LoadedWebTarget): Promise<FoundTarget> {
  const { headless } = target
  if (target.browser === 'firefox' || target.browser === 'webkit') {
    const choice = webDriverChoice(process.env)
    if (!choice.ok) return { ok: false, failure: refusal('setup_failed', choice.message, 'no-web-target', { app, target: target.name }) }
    if (choice.driver === 'playwright') return onPlaywright(target.browser, target.executablePath, headless)
  }
  if (target.browser === 'firefox') {
    const found = await findFirefoxExecutable(target, app, process.env)
    return found.ok ? { ok: true, target: { engine: 'firefox', executablePath: found.path, headless } } : { ok: false, failure: found.failure }
  }
  if (target.browser === 'webkit') {
    const found = webKitBuildPath(target, process.env)
    return found.ok ? { ok: true, target: { engine: 'webkit', executablePath: found.path, headless } } : { ok: false, failure: found.failure }
  }
  const found = await findTargetExecutable(target)
  return found.ok ? { ok: true, target: { engine: 'chromium', executablePath: found.path, headless } } : { ok: false, failure: found.failure }
}

// A Firefox or WebKit target on the Playwright driver: the program its config names, or Playwright's own build of the
// engine. The driver loads only for a holder that runs on it.
async function onPlaywright(engine: 'firefox' | 'webkit', named: string | undefined, headless: boolean): Promise<FoundTarget> {
  if (named !== undefined) return { ok: true, target: { engine, executablePath: named, headless } }
  try {
    const { playwrightExecutable } = await import('../driver/playwright/index.ts')
    return { ok: true, target: { engine, executablePath: await playwrightExecutable(engine), headless } }
  } catch (error) {
    return { ok: false, failure: refusal('setup_failed', `Could not find Playwright's own ${engine === 'firefox' ? 'Firefox' : 'WebKit'} build: ${errorMessage(error)}`, 'no-web-target') }
  }
}

/** Whether a config target runs in a browser: not an Electron app, and not a native one. */
export function isWebTarget(target: LoadedTarget): target is LoadedWebTarget {
  return !('platform' in target) && target.browser !== 'electron'
}

function engineOf(target: LoadedWebTarget): WebEngine {
  return target.browser === 'firefox' || target.browser === 'webkit' ? target.browser : 'chromium'
}

function targetKey(app: string, target: string): string {
  return JSON.stringify([app, target])
}
