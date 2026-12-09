import type { Emulation, OwnedBrowser } from '../../driver/contract.ts'
import type { LoadedApp, LoadedConfig, LoadedElectronTarget, LoadedTarget } from '../../config/loaded.ts'
import type { PlaywrightLaunch } from '../../driver/choice.ts'
import type { NativeTools } from '../../native/processes.ts'
import type { Failure } from '../../protocol/failures.ts'
import type { Timeouts } from '../../protocol/timeouts.ts'
import type { AppServerHandle } from '../../runner/app-server.ts'
import type { WebTarget } from '../../runner/browser-pool.ts'
import type { ResolvedSecrets } from '../../runner/secrets.ts'
import type { CliDependencies } from '../command.ts'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { openingCapabilities, undeclared } from '../../driver/capabilities.ts'
import { checkElectronFiles, readElectronVersion } from '../../driver/electron.ts'
import { playwrightCapabilities } from '../../driver/playwright/capabilities.ts'
import { aiSdkProviders, missingPackage, type AiSdkProvider } from '../../evaluation/ai-sdk.ts'
import { environmentCredential, judgeVariables, learnJudgeCredentials } from '../../evaluation/judges.ts'
import { meetsMinimum, minimumNodeVersion, probeTransformer } from '../../loader/node.ts'
import { systemTools } from '../../native/processes.ts'
import { Deadline } from '../../protocol/deadline.ts'
import { errorMessage } from '../../protocol/failures.ts'
import { appLogFile, targetBrowserLogFile } from '../../protocol/run-folder.ts'
import { withoutCredentials } from '../../protocol/url.ts'
import { variantKey } from '../../protocol/variant.ts'
import { retestCommand } from '../../reporters/commands.ts'
import { describeRunning, describeStarted } from '../../reporters/format.ts'
import { describeBrowser, describeProxy } from '../../reporters/targets.ts'
import { engineOf, namedDevice, playwrightChannel } from '../../runner/browser-pool.ts'
import { Redactor } from '../../runner/redactor.ts'
import { resolveSecrets } from '../../runner/secrets.ts'
import { targetDriver } from '../../runner/target-drivers.ts'
import { isInstalledBrowser } from '../install/browser-install.ts'
import { checkMedia } from '../install/media-doctor.ts'
import { checkNativeTarget, checkScreenRecording } from '../install/doctor-rows.ts'

/** One thing `doctor` checked: what, how it went, and for a problem, how to fix it. */
export type Check = { group: string; subject: string; ok: boolean; text: string; detail?: string; fix?: string; noticeText?: string }

type CheckDependencies = Pick<
  CliDependencies,
  'launchBrowser' | 'probeReady' | 'startAppServer' | 'env' | 'signal'
>

/**
 * `hiddenVariables` are left out of the environment of every browser and server `doctor` starts. `tools` are the macOS
 * tools the Screen Recording row runs, the system's unless a test passes fakes.
 */
export type CheckContext = { dependencies: CheckDependencies; timeouts: Timeouts; logFolder: string; node?: NodeFacts; hiddenVariables?: readonly string[]; tools?: NativeTools }

/**
 * The Node that runs `doctor`, which a run's test file processes run on too: its version, and what Node says when it is
 * asked to load TypeScript as a test file's process loads it, undefined when it does. Read from this process unless
 * given.
 */
export type NodeFacts = { version: string; probeTransformer: (env: CheckDependencies['env']) => string | undefined }

type Launched = { ok: true; browser: Pick<OwnedBrowser, 'product' | 'version' | 'executablePath'> } | { ok: false; message: string; logFile: string }
/** An `env` secret as `doctor` reads it, on its own, so that every one is reported. */
type EnvironmentSecret = { name: string; variable: string; resolved: ResolvedSecrets }

/**
 * Checks Node, then every target of every app, then each app's address, then the pinned builds, whether a macOS app's
 * window may be captured, the media tools, the secrets read from the environment, and the judges' credentials read from
 * the environment, which an AI check needs. Node is listed only when it falls
 * short: older than Retest's minimum, or unable to load TypeScript as test files load it. Each browser is launched once
 * for each screen it emulates, as a run launches it, tried with a click and a picture, and closed; a server `doctor`
 * starts is stopped again, and one that was already running is left alone. The secrets
 * and the judges' credentials are read first, so the log of a server that prints its settings never holds one, and the
 * variables the judges' credentials are read from are left out of the environment each browser and server is given, as
 * a run leaves them out. Every printed field and each browser's output are redacted with those values too.
 *
 * @example const checks = await runChecks(config, { dependencies, timeouts, logFolder })
 */
export async function runChecks(config: LoadedConfig, context: CheckContext): Promise<Check[]> {
  const checks: Check[] = checkNode(context.node ?? { version: process.versions.node, probeTransformer }, context.dependencies.env)
  const launches = new Map<string, Promise<Launched>>()
  const secrets = environmentSecrets(config, context.dependencies.env)
  const redactor = redactorFor(secrets)
  learnJudgeCredentials({ evaluation: config.evaluation, env: context.dependencies.env, redactor })
  const judges = judgeVariables(config.evaluation)
  const hidden = judges.length === 0 ? {} : { hiddenVariables: judges }
  for (const app of config.apps.values()) {
    for (const target of app.targets.values()) {
      if (context.dependencies.signal.aborted) return redactChecks(checks, redactor)
      checks.push(await checkTarget(app, target, { ...context, ...hidden, launches, redactor }))
    }
    if (context.dependencies.signal.aborted) return redactChecks(checks, redactor)
    const server = await checkServer(app, { ...context, ...hidden, redactor })
    if (server !== undefined) checks.push(server)
  }
  checks.push(...(await checkScreenRecording(config, { tools: { ...(context.tools ?? systemTools), ...hidden }, signal: context.dependencies.signal })))
  checks.push(...await checkMedia(config, context.dependencies.env))
  checks.push(...checkSecrets(secrets))
  checks.push(...checkJudgeCredentials(config, context.dependencies.env), ...checkJudgePackages(config))
  return redactChecks(checks, redactor)
}

// Paths and command lines are display text too: a config can build either with a value from the environment.
function redactChecks(checks: readonly Check[], redactor: Redactor): Check[] {
  return checks.map((check) => ({
    ...check,
    group: redactor.redact(check.group),
    subject: redactor.redact(check.subject),
    text: redactor.redact(check.text),
    ...(check.detail === undefined ? {} : { detail: redactor.redact(check.detail) }),
    ...(check.fix === undefined ? {} : { fix: redactor.redact(check.fix) }),
    ...(check.noticeText === undefined ? {} : { noticeText: redactor.redact(check.noticeText) }),
  }))
}

type TargetContext = CheckContext & { launches: Map<string, Promise<Launched>>; redactor: Redactor }

// A target whose driver does not exist is refused as a run refuses it, and nothing is launched for it. A native target
// has the drivers a run gives it; its row reads Xcode as a run does and the executor builds in the cache, and nothing is
// started. On Windows, where those drivers do not run, its row is the refusal a run gives it.
async function checkTarget(app: LoadedApp, loaded: LoadedTarget, context: TargetContext): Promise<Check> {
  const subject = targetCall(loaded)
  const native = targetDriver(app.name, loaded, { native: true })
  if (!native.ok && 'platform' in loaded) return { group: app.name, subject, ok: false, text: native.failure.message }
  if (native.ok && (native.driver === 'ios-simulator' || native.driver === 'macos' || native.driver === 'android')) {
    const tools = { ...(context.tools ?? systemTools), ...(context.hiddenVariables === undefined ? {} : { hiddenVariables: context.hiddenVariables }) }
    return checkNativeTarget({ app: app.name, subject, target: native.target, env: context.dependencies.env }, { tools, signal: context.dependencies.signal })
  }
  const driver = targetDriver(app.name, loaded)
  if (!driver.ok) return { group: app.name, subject, ok: false, text: driver.failure.message }
  if (driver.driver === 'electron') return checkElectron(app, driver.target, subject)
  const { target } = driver
  const program = programOf(target)
  // A device by name is Playwright's, and a screen the engine cannot give, as a phone's layout on Firefox, is refused
  // before any launch, each in a run's own words.
  const device = typeof target.emulate === 'string' ? await namedDevice(await import('../../driver/playwright/index.ts'), app.name, target) : undefined
  const emulation = typeof target.emulate === 'object' ? target.emulate : device?.ok === true ? device.value.emulation : undefined
  const refused = device?.ok === false ? device.failure : undeclared(playwrightCapabilities(program.engine), openingCapabilities(emulation === undefined ? {} : { emulation }))
  if (refused !== undefined) return { group: app.name, subject, ok: false, text: oneLine(refused.message) }
  // Targets that differ only in their name, proxy or context settings launch the same browser, so it is launched once.
  const key = JSON.stringify([program, target.headless, target.emulate ?? null])
  const launch = { program, appTarget: variantKey({ [app.name]: target.name }), headless: target.headless, emulation }
  const launching = context.launches.get(key) ?? launchOnce(launch, context)
  context.launches.set(key, launching)
  const launched = await launching
  // A launch that left no log, as one whose log's folder could not be made, names none.
  if (!launched.ok) return { group: app.name, subject, ok: false, text: launched.message, ...(existsSync(launched.logFile) ? { fix: `The browser's log is at ${launched.logFile}.` } : {}) }
  // The proxy is a setting of each page's context, so the launch cannot check it; the line names it.
  const proxy = target.proxy === undefined ? '' : ` · ${describeProxy(target.proxy)}`
  return { group: app.name, subject, ok: true, text: `${describeBrowser(launched.browser)}${proxy}`, detail: launched.browser.executablePath }
}

// An Electron app runs its own code as it starts, so `doctor` checks its files and leaves the start to a run: that the
// binary is a file it may execute, that the app is there, and which Electron release the binary's files state, when they
// state one. A packaged app's files may state none; a run then reads the release from what the app reports.
async function checkElectron(app: LoadedApp, target: LoadedElectronTarget, subject: string): Promise<Check> {
  const check = { group: app.name, subject, detail: target.executablePath }
  try {
    await checkElectronFiles(target.executablePath, target.appPath)
  } catch (error) {
    return { ...check, ok: false, text: errorMessage(error) }
  }
  const release = await readElectronVersion(target.executablePath, '')
  const text = release === undefined
    ? 'an executable and the app found, but the binary\'s files name no Electron release; a run checks what the app reports, and starts it'
    : `Electron ${release} and the app found; a run starts the app`
  return { ...check, ok: true, text }
}

/** What the Playwright driver starts for a browser target: its engine, and the program or the channel, when it is not Playwright's own build. */
type Program = Pick<PlaywrightLaunch, 'engine' | 'executablePath' | 'channel'>

// What a run starts for a browser target, as the browser pool plans it: Chrome and Edge from Playwright's channels, and
// any other target the program it names, or Playwright's own build of the engine.
function programOf(target: WebTarget): Program {
  const engine = engineOf(target)
  const channel = playwrightChannel(target)
  if (channel !== undefined) return { engine, channel }
  return 'executablePath' in target && target.executablePath !== undefined ? { engine, executablePath: target.executablePath } : { engine }
}

type Launch = { program: Program; headless: boolean; appTarget: string; emulation: Emulation | undefined }

// The log is named after the app target, as a run names it. A browser that starts but fails the probe is a problem too,
// told ahead of a failure to close it.
async function launchOnce({ program, headless, appTarget, emulation }: Launch, context: CheckContext & { redactor: Redactor }): Promise<Launched> {
  const { dependencies, timeouts, hiddenVariables, redactor } = context
  const logFile = join(context.logFolder, targetBrowserLogFile(appTarget))
  let browser: OwnedBrowser
  try {
    const redact = redactor.active ? { redact: (text: string) => redactor.redact(text) } : {}
    browser = await dependencies.launchBrowser({ ...program, logFile, headless, ...(hiddenVariables === undefined ? {} : { hiddenVariables }), ...redact }, timeouts.setup)
  } catch (error) {
    return { ok: false, message: errorMessage(error), logFile }
  }
  const probed = await probeClick(browser, { program, emulation, limitMs: timeouts.action, signal: dependencies.signal }).catch((error: unknown) => `trying a click on a blank page failed: ${oneLine(errorMessage(error))} ${probeAdvice(program, emulation)}`)
  // Nothing is saved, so the browser is ended at once: Chrome takes seconds to quit by itself once it opened a page. On
  // Windows the close keeps its time, which the launch's job needs to empty.
  const closing = await browser.close(process.platform === 'win32' ? timeouts.cleanup : 0).then(() => '', (error: unknown) => `then did not close: ${errorMessage(error)}`)
  if (probed === undefined && closing === '') return { ok: true, browser: { product: browser.product, version: browser.version, executablePath: browser.executablePath } }
  return { ok: false, message: `${describeBrowser(browser)} started, ${probed === undefined ? closing : `but ${probed}${closing === '' ? '' : ` It ${closing}`}`}`, logFile }
}

// A page of the probe's own, served by a route, so no app page is touched and nothing reaches the network or the disk.
const probePage = { url: 'http://retest.invalid/', body: '<meta name="viewport" content="width=device-width"><link rel="icon" href="data:,"><title>Probe</title><button onclick="document.title = \'heard\'">Probe</button>' }

type Probe = { program: Program; emulation: Emulation | undefined; limitMs: number; signal: AbortSignal }

// Opens the probe's page, clicks its button as a test's click goes (a tap on a touch screen), reads that the page heard
// it, and takes one picture, all within `limitMs`, a run's action timeout. Says what failed and what to try, or undefined
// when all of it went or doctor was interrupted.
async function probeClick(browser: OwnedBrowser, { program, emulation, limitMs, signal }: Probe): Promise<string | undefined> {
  if (signal.aborted) return undefined
  const deadline = new Deadline(limitMs, { signal })
  const advice = probeAdvice(program, emulation)
  // A step that ran out of the time says so with the limit; any other failure is told in the driver's own words.
  const failed = (step: string, failure: Failure, then = ''): string => `${step}${failure.class === 'timeout' || deadline.expired ? ` within ${limitMs / 1000} s.${then}` : `: ${oneLine(failure.message)}`} ${advice}`
  const refusal = (error: unknown): { ok: false; failure: Failure } => ({ ok: false, failure: { class: 'setup_failed', message: errorMessage(error) } })
  const page = await browser.newPage(emulation === undefined ? {} : { emulation }, deadline.commandTimeoutMs).catch(refusal)
  if ('failure' in page) return failed('a blank page did not open', page.failure)
  const routed = (await page.addRouteIn?.('page', probePage.url, { contentType: 'text/html', body: probePage.body }, deadline.commandTimeoutMs).catch(refusal)) ?? refusal(new Error('The page cannot answer a request itself.'))
  const opened = routed.ok ? await page.execute({ kind: 'goto', url: probePage.url }, deadline.commandTimeoutMs, signal) : routed
  if (!opened.ok) return failed('a blank page did not open', opened.failure)
  const press = emulation?.touch === true ? 'tap' : 'click'
  const pressed = await page.execute({ kind: press, locator: { by: 'role', role: 'button' } }, deadline.commandTimeoutMs, signal)
  if (!pressed.ok) return failed(`a ${press} on a blank page did not land`, pressed.failure, ' Tests on this browser will time out.')
  const title = await page.readPage([], deadline.commandTimeoutMs).then((reading) => reading.title, () => undefined)
  if (title !== 'heard') return `a blank page did not hear a ${press} on its button. ${advice}`
  const picture = await page.screenshot(deadline.commandTimeoutMs).catch(refusal)
  if ('failure' in picture) return failed('a picture of a blank page was not taken', picture.failure, ' Pictures in tests on this browser will time out.')
  return picture.byteLength > 0 ? undefined : `a picture of a blank page came back empty. ${advice}`
}

// Two other browsers for the app, never Firefox for a phone's layout, which it cannot give, and the install command for
// a browser Playwright's installer installs.
function probeAdvice({ engine, channel, executablePath }: Program, emulation: Emulation | undefined): string {
  const first = channel?.startsWith('chrome') === true ? 'chromium()' : 'chrome()'
  const second = engine !== 'firefox' && emulation?.isMobile !== true ? 'firefox()' : engine === 'webkit' ? undefined : 'webkit()'
  const name = channel ?? engine
  const install = executablePath === undefined && isInstalledBrowser(name) ? `, or install it again with ${retestCommand} install ${name}` : ''
  return `Try ${second === undefined ? first : `${first} or ${second}`} for this app${install}.`
}

// A message of several lines as one line of a check.
const oneLine = (text: string): string => text.replace(/\.?\n/g, '. ')

type ServerContext = CheckContext & { redactor: Redactor }

async function checkServer(app: LoadedApp, context: ServerContext): Promise<Check | undefined> {
  const { dependencies, timeouts, redactor, hiddenVariables } = context
  if (app.start === undefined) {
    if (app.baseUrl === undefined) return undefined
    const check = { group: app.name, subject: withoutCredentials(app.baseUrl) }
    if (await dependencies.probeReady(app.baseUrl, timeouts.navigation)) return { ...check, ok: true, text: 'answered' }
    return { ...check, ok: false, text: 'did not answer', fix: 'Start the app, or add start to the config so Retest starts it.' }
  }
  const { start } = app
  const ready = withoutCredentials(start.ready)
  const check = { group: app.name, subject: start.command }
  const logFile = join(context.logFolder, appLogFile(app.name))
  let server: AppServerHandle
  try {
    const hidden = hiddenVariables === undefined ? {} : { hiddenVariables }
    server = await dependencies.startAppServer({ name: app.name, start, logFile, redactor, signal: dependencies.signal, ...hidden }, start.timeoutMs ?? timeouts.setup)
  } catch (error) {
    return { ...check, ok: false, text: errorMessage(error).replaceAll(start.ready, ready), fix: 'Check start in the config: its command, and ready, the address that answers once the app is up.' }
  }
  if (server.status === 'reused') return { ...check, ok: true, text: describeRunning(ready) }
  try {
    await server.stop(timeouts.cleanup)
  } catch (error) {
    return { ...check, ok: false, text: `${describeStarted(ready, server.durationMs)}, then did not stop: ${errorMessage(error).replaceAll(start.ready, ready)}` }
  }
  return { ...check, ok: true, text: `${describeStarted(ready, server.durationMs)}, then stopped` }
}

// A function source is called only when a test types its secret, so only environment variables are read.
function environmentSecrets(config: LoadedConfig, env: CheckDependencies['env']): EnvironmentSecret[] {
  return [...config.secrets].flatMap(([name, secret]) => {
    if (!('env' in secret.source)) return []
    return [{ name, variable: secret.source.env, resolved: resolveSecrets({ ...config, secrets: new Map([[name, secret]]) }, env) }]
  })
}

function redactorFor(secrets: readonly EnvironmentSecret[]): Redactor {
  const redactor = new Redactor()
  const values = secrets.flatMap(({ resolved }) => (resolved.ok ? [...resolved.secrets] : []))
  for (const [name, secret] of values) if ('value' in secret) redactor.learn(name, secret.value)
  return redactor
}

// A version below the minimum says so on its own: TypeScript is not tried then.
function checkNode(node: NodeFacts, env: CheckDependencies['env']): Check[] {
  if (!meetsMinimum(node.version)) {
    const fix = `Install Node ${minimumNodeVersion} or later, then run ${retestCommand} doctor again.`
    return [{ group: 'node', subject: `v${node.version}`, ok: false, text: `Retest needs Node ${minimumNodeVersion} or later.`, fix }]
  }
  const problem = node.probeTransformer(env)
  if (problem === undefined) return []
  const text = `Node could not load TypeScript as a test file's process loads it: ${problem}`
  const fix = "Test files load with Node's own TypeScript transformer. Remove what turns it off, such as --no-experimental-strip-types in NODE_OPTIONS."
  return [{ group: 'node', subject: 'TypeScript', ok: false, text, fix }]
}

function checkSecrets(secrets: readonly EnvironmentSecret[]): Check[] {
  return secrets.map(({ name, variable, resolved }) => {
    const check = { group: 'secrets', subject: name }
    return resolved.ok ? { ...check, ok: true, text: `${variable} is set` } : { ...check, ok: false, text: resolved.failure.message }
  })
}

// Doctor loads the config and no test file, so it cannot tell which tests make an AI check: every judge the config
// declares is checked. A credential is read as a check reads it, without calling the model; a function's credential is
// read only when a check uses its judge, so it is left to a run.
function checkJudgeCredentials(config: LoadedConfig, env: CheckDependencies['env']): Check[] {
  return [...(config.evaluation?.judges.values() ?? [])].flatMap((judge) => [...judge.credentials].flatMap(([name, source]) => {
    if (!('env' in source)) return []
    const read = environmentCredential({ judge: judge.name, name, variable: source.env }, env)
    const check = { group: 'judges', subject: `${judge.name}.${name}` }
    return [typeof read === 'string' ? { ...check, ok: true, text: `${source.env} is set` } : { ...check, ok: false, text: read.problem }]
  }))
}

// Retest's AI SDK adapter imports ai and its provider's package when a check first uses its judge. Doctor only resolves
// each, as that import would, and names one that is missing as a run names it.
function checkJudgePackages(config: LoadedConfig): Check[] {
  const missing = new Map<string, string>()
  for (const judge of config.evaluation?.judges.values() ?? []) {
    const provider = Object.keys(aiSdkProviders).find((each): each is AiSdkProvider => each === judge.options['provider'])
    if (judge.adapter.kind !== 'package' || judge.adapter.specifier !== 'retest/evaluation/ai-sdk' || provider === undefined) continue
    for (const name of ['ai', aiSdkProviders[provider]] as const) {
      try { import.meta.resolve(name) } catch (error) { if (!missing.has(name)) missing.set(name, missingPackage(name, provider, errorMessage(error))) }
    }
  }
  return [...missing].map(([name, text]) => ({ group: 'judges', subject: name, ok: false, text }))
}

/**
 * A target as the config would write it, after its name when that differs from the browser's or the platform's: the
 * call for Chromium, Chrome, Edge and Electron, its paths left out, and the object for any other.
 *
 * @example targetCall({ name: 'beta', browser: 'chrome', channel: 'beta', headless: true }) // "beta: chrome({ channel: 'beta' })"
 */
function targetCall(target: LoadedTarget): string {
  if ('platform' in target) {
    const device = target.platform === 'ios-simulator' ? `, device: '${target.device}', runtime: '${target.runtime}'` : target.platform === 'android' ? `, ${'serial' in target.device ? `serial: '${target.device.serial}'` : `device: '${target.device.name}'`}` : ''
    const driver = target.platform === 'ios-simulator' && target.driver === 'agent-device' ? ", driver: 'agent-device'" : ''
    const shape = `{ platform: '${target.platform}'${device}${driver} }`
    return target.name === target.platform ? shape : `${target.name}: ${shape}`
  }
  if (target.browser === 'firefox' || target.browser === 'webkit') {
    const shape = `{ browser: '${target.browser}' }`
    return target.name === target.browser ? shape : `${target.name}: ${shape}`
  }
  if (target.browser === 'electron') return target.name === target.browser ? 'electron({ ... })' : `${target.name}: electron({ ... })`
  const settings = [
    ...(target.browser !== 'chromium' && target.channel !== 'stable' ? [`channel: '${target.channel}'`] : []),
    ...(target.emulate === undefined ? [] : [typeof target.emulate === 'string' ? `emulate: '${target.emulate}'` : 'emulate: { ... }']),
    ...(target.headless ? [] : ['headless: false']),
  ]
  const call = `${target.browser}(${settings.length === 0 ? '' : `{ ${settings.join(', ')} }`})`
  return target.name === target.browser ? call : `${target.name}: ${call}`
}
