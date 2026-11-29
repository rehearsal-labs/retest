import type { SessionCallHandler } from '../../src/session/holder.ts'
import type { HolderSettings } from '../../src/session/settings.ts'
import type { LaterCall } from '../../src/session/wire.ts'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { chromium, env } from '../../src/index.ts'
import { configFingerprint } from '../../src/session/holder-files.ts'
import { SessionHolder } from '../../src/session/holder.ts'
import { defaultHolderSettings } from '../../src/session/settings.ts'
import { retestVersion } from '../../src/version.ts'
import { agentFakeLauncher } from './agent-fakes.ts'
import { loadedConfig } from './cli-fixtures.ts'

// A session holder over a fake browser, for the session unit tests: a project folder with a config file whose bytes
// the holder fingerprints, a config of two apps on two browsers with one secret, and the fake launcher every browser
// comes from. Nothing starts a real browser.

/** The value of the config's one secret, `password`, in the environment a holder is given. */
export const fakePassword = 'correct-horse-battery'

export const fakeBaseUrl = 'http://127.0.0.1:4173'

/** A project folder and its config file, which the holder reads as bytes; the config it loads is `fakeConfig`. */
export function fakeProject(root: string): string {
  const configFile = join(root, 'retest.config.ts')
  writeFileSync(configFile, 'export default {}\n')
  return configFile
}

/** Two apps, web and admin, each a Chromium target with a base URL; web is the default; one secret from TEST_PASSWORD. */
export function fakeConfig(root: string): unknown {
  return {
    apps: { web: chromium({ executablePath: join(root, 'chrome'), baseUrl: fakeBaseUrl }), admin: chromium({ executablePath: join(root, 'chrome-admin'), baseUrl: 'http://127.0.0.1:4174' }) },
    defaultApp: 'web',
    secrets: { password: env('TEST_PASSWORD') },
  }
}

export type FakeHolderOptions = {
  readonly starter?: string
  readonly settings?: Partial<HolderSettings>
  readonly calls?: Partial<Record<LaterCall, SessionCallHandler>>
  readonly emptyMs?: number
  readonly env?: Record<string, string>
}

/** A holder of the project at `root`, its browsers from a fake launcher, its session numbers counted from 1. */
export function fakeHolder(root: string, options: FakeHolderOptions = {}): { holder: SessionHolder; fake: ReturnType<typeof agentFakeLauncher> } {
  const config = loadedConfig(root, fakeConfig(root))
  const fake = agentFakeLauncher()
  let numbers = 0
  const holder = new SessionHolder({
    project: root,
    retest: retestVersion,
    starter: options.starter ?? 'start-mark',
    env: options.env ?? { TEST_PASSWORD: fakePassword },
    settings: { ...defaultHolderSettings, ...options.settings },
    dependencies: {
      loadConfig: async () => ({ ok: true, config }),
      fingerprint: configFingerprint,
      findTarget: async (_app, target) => ({ ok: true, target: { engine: 'chromium', executablePath: join(root, target.name) } }),
      launchers: { chromium: fake.launch },
      nextNumber: () => {
        numbers += 1
        return numbers
      },
      logFolder: join(root, 'logs'),
    },
    ...(options.calls === undefined ? {} : { calls: options.calls }),
    emptyMs: options.emptyMs ?? 60_000,
  })
  return { holder, fake }
}
