import type { NativeNetworkDeclaration } from '../diagnostics/native-network.ts'
import type { DiagnosticsPolicy } from '../diagnostics/policy.ts'
import type { AppPixelRules } from '../media/policy.ts'
import type { ContextSettings } from '../protocol/context-settings.ts'
import type { Emulation } from '../protocol/emulation.ts'
import type { Timeouts } from '../protocol/timeouts.ts'
import type { Variant } from '../protocol/variant.ts'
import type { DeviceName } from './devices.ts'
import type { LoadedEvaluation } from './read-evaluation.ts'
import type { RecordingSettings } from './read-recording.ts'
import type { Channel, InboxContext, SecretContext } from './types.ts'

// A config as the runner reads it: validated, with defaults filled in and paths absolute. Maps keep the
// config's order and cannot confuse a name such as "constructor" with an inherited property.

/** `cwd` is absolute. */
export type LoadedStart = { readonly command: string; readonly ready: string; readonly cwd: string; readonly timeoutMs?: number }

/**
 * A named device, or a screen of the config's own with `isMobile` filled in. A name is one of Retest's own devices, or,
 * on the Playwright driver, one of Playwright's, which the driver reads from Playwright's table.
 */
export type LoadedEmulation = DeviceName | (string & {}) | Emulation

/** A proxy's address as `scheme://host:port`, and its bypass rules, none when the config lists none. */
export type LoadedProxy = { readonly server: string; readonly bypass: readonly string[] }

/** A secret of the config by its name, as a target's credentials name it. */
export type LoadedSecretName = { readonly secret: string }

/**
 * HTTP credentials as the config gives them: the password by its secret's name, the user name as text or by its
 * secret's name, and the origin they go to when the config names one; without it they go to the app's base URL's.
 */
export type LoadedHttpCredentials = { readonly username: string | LoadedSecretName; readonly password: LoadedSecretName; readonly origin?: string }

/** A target's browser context settings as the config gives them, with secrets by name: the runner reads the values. */
export type LoadedContextSettings = Omit<ContextSettings, 'httpCredentials'> & { readonly httpCredentials?: LoadedHttpCredentials }

/** `context` is there when the target sets any of the browser context's settings. */
type LoadedWebSettings = {
  readonly name: string
  readonly headless: boolean
  readonly emulate?: LoadedEmulation
  readonly proxy?: LoadedProxy
  readonly context?: LoadedContextSettings
}

/**
 * A target the Chromium driver runs. `executablePath` is absolute. `headlessShell` is there only when the config says it;
 * `runsHeadlessShell` in src/runner/target-executable.ts reads what a run then starts.
 */
export type LoadedChromiumTarget = LoadedWebSettings &
  ({ readonly browser: 'chromium'; readonly executablePath?: string; readonly headlessShell?: boolean } | { readonly browser: 'chrome' | 'edge'; readonly channel: Channel })

/** A Firefox or WebKit target, which no driver runs yet. `executablePath` is absolute. */
export type LoadedEngineTarget = LoadedWebSettings &
  ({ readonly browser: 'firefox'; readonly executablePath?: string } | { readonly browser: 'webkit'; readonly executablePath?: string })

/** A Firefox target, which Retest's Firefox driver runs over WebDriver BiDi. `executablePath` is absolute. */
export type LoadedFirefoxTarget = Extract<LoadedEngineTarget, { readonly browser: 'firefox' }>

/**
 * A WebKit target, which Retest's WebKit driver runs over the inspector pipe of Playwright's WebKit build. `executablePath`
 * is absolute and names the unpacked build's folder or the executable inside it.
 */
export type LoadedWebKitTarget = Extract<LoadedEngineTarget, { readonly browser: 'webkit' }>

export type LoadedWebTarget = LoadedChromiumTarget | LoadedEngineTarget

/**
 * An Electron app's target, which the Chromium driver runs over the app's own debugging pipe. `executablePath`,
 * `appPath` and `userDataDir` are absolute; `args` are empty when the config gives none, and `userDataDir` is absent
 * when each launch takes a new folder in the temporary folder, removed when the app quits. It never emulates a screen
 * or goes through a proxy.
 */
export type LoadedElectronTarget = {
  readonly name: string
  readonly browser: 'electron'
  readonly executablePath: string
  readonly appPath: string
  readonly args: readonly string[]
  readonly userDataDir?: string
  readonly emulate?: never
  readonly proxy?: never
  readonly context?: never
}

/**
 * Where a native app's diagnostics come from: its standard output, unless `logs` is 'none', and the network file its
 * `network` names, with an absolute path. A target whose config declares none has no `diagnostics`, which reads as
 * standard output and no network source.
 */
export type LoadedNativeDiagnostics = { readonly logs: 'stdout' | 'none'; readonly network?: NativeNetworkDeclaration }

/**
 * A native app's target. `appPath` is absolute. It never emulates a screen or goes through a proxy: those belong to
 * browsers. `driver` is present only for a target that runs through agent-device: every Android target, and an iOS
 * simulator target that asks for it. An Android target names its device by `device` or by `serial`, never both.
 */
export type LoadedNativeTarget = { readonly arguments?: readonly string[]; readonly environment?: Readonly<Record<string, string>>; readonly diagnostics?: LoadedNativeDiagnostics; readonly name: string; readonly emulate?: never; readonly proxy?: never; readonly context?: never } & (
  | { readonly platform: 'ios-simulator'; readonly appPath: string; readonly device: string; readonly runtime: string; readonly driver?: 'agent-device' }
  | { readonly platform: 'macos'; readonly appPath: string; readonly driver?: never }
  | { readonly platform: 'android'; readonly appPath: string; readonly package: string; readonly device: { readonly name: string } | { readonly serial: string }; readonly driver: 'agent-device' }
)

/** A native target that runs through agent-device: an iOS simulator target that asks for it, or any Android target. */
export type LoadedAgentDeviceTarget = Exclude<LoadedNativeTarget, { readonly platform: 'macos' }> & { readonly driver: 'agent-device' }

export type LoadedTarget = LoadedWebTarget | LoadedElectronTarget | LoadedNativeTarget

export type LoadedApp = {
  readonly name: string
  readonly baseUrl?: string
  readonly start?: LoadedStart
  readonly targets: ReadonlyMap<string, LoadedTarget>
}

/**
 * Where a secret comes from: an environment variable the run reads once, at its start, or a function the parent
 * calls on each use, passing the context on to the config's function. `read` resolves to a non-empty string, or
 * rejects with an error that never holds the value.
 */
export type LoadedSecretSource = { readonly env: string } | { readonly read: (context: SecretContext) => Promise<string> }

/** A secret's source, and the origins beyond its test's apps' base URLs where it may be typed. */
export type LoadedSecret = { readonly source: LoadedSecretSource; readonly origins: readonly string[] }

/**
 * An inbox: its function, which the parent calls on each look and whose answer it checks itself, and the origins
 * beyond its test's apps' base URLs where its links open and its codes are typed.
 */
export type LoadedInbox = { readonly read: (context: InboxContext) => Promise<unknown>; readonly origins: readonly string[] }

/**
 * `file` is the config's absolute path. `defaultApp` is absent when several apps leave it unnamed. `inboxes` is absent
 * when the config declares none. `tags`,
 * `states` and `locks` are absent when the config does not list them. `testIds` only feeds the type check, so it is
 * not kept. `evaluation` is absent when the config declares no judges, and `diagnostics` when it sets no diagnostics.
 * `recording` is absent when the config has no `recording` block, and `pixels` when it states no app's pixel rules.
 * `strict` is present only when the config turns it on.
 */
export type LoadedConfig = {
  readonly file: string
  readonly apps: ReadonlyMap<string, LoadedApp>
  readonly defaultApp?: string
  readonly runs: readonly Readonly<Variant>[]
  readonly secrets: ReadonlyMap<string, LoadedSecret>
  readonly inboxes?: ReadonlyMap<string, LoadedInbox>
  /** The attribute a web page's test ids are read from, when the config names one other than `data-testid` (C-004). */
  readonly testIdAttribute?: string
  readonly tags?: readonly string[]
  readonly states?: readonly string[]
  readonly locks?: readonly string[]
  readonly timeouts: Readonly<Partial<Timeouts>>
  readonly evaluation?: LoadedEvaluation
  readonly diagnostics?: DiagnosticsPolicy
  readonly recording?: RecordingSettings
  readonly pixels?: ReadonlyMap<string, AppPixelRules>
  readonly strict?: true
}
