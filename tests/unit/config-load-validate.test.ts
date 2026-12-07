import type { LoadedConfig } from '../../src/config/loaded.ts'
import assert from 'node:assert/strict'
import { existsSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { isContinuousIntegration, onlyInContinuousIntegration } from '../../src/cli/continuous-integration.ts'
import { app, chrome, chromium, defineConfig, edge, env } from '../../src/config/define.ts'
import { configFileName, findConfigFile, loadConfig } from '../../src/config/load.ts'
import { Problems } from '../../src/config/problems.ts'
import { defaultRecordingSettings, readPixels, readRecording, recordsApp, resolveRecording } from '../../src/config/read-recording.ts'
import { validateConfig } from '../../src/config/validate.ts'
import { useProject } from '../../src/loader/project.ts'
import { defaultAppPixelRules } from '../../src/media/policy.ts'
import { isPlainObject } from '../../src/protocol/schema.ts'
import { maxTimeout } from '../../src/protocol/timeouts.ts'
import { tempProject } from '../support/project.ts'
import { fakeCli, playing } from './cli-fixtures.ts'
import { browserPath, file, passingRun, projectFolder } from './reporters-fixtures.ts'

const configPath = '/work/retest.config.ts'

function loaded(value: unknown): LoadedConfig {
  const result = validateConfig(value, configPath)
  assert.ok(result.ok, result.ok ? '' : result.failure.message)
  return result.config
}

/** Every problem the config has, as `key: message` lines. */
function problems(value: unknown): string[] {
  const result = validateConfig(value, configPath)
  assert.equal(result.ok, false, 'expected the config to be rejected')
  if (result.ok) return []
  assert.equal(result.failure.class, 'usage')
  const lines = result.failure.message.split('\n')
  return lines.length === 1 ? [lines[0]?.slice(`${configPath}: `.length) ?? ''] : lines.slice(1).map((line) => line.trim())
}

// Holds only when both types are the same, so a widened literal fails the type check of this file.
type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
function sameType<A, B>(check: Same<A, B>): void {
  assert.equal(check, true)
}

// A path inside a pattern: a Windows path's backslashes and a folder's dots are literal.
function escapePattern(text: string): string {
  return text.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

describe('defineConfig and app', () => {
  test('return what they are given', () => {
    const options = { targets: { chromium: chromium() } }
    assert.equal(app(options), options)
    const config = { apps: { web: app(options) } }
    assert.equal(defineConfig(config), config)
  })

  test('keep every name a literal type', () => {
    const config = defineConfig({
      apps: {
        web: app({ baseUrl: 'http://127.0.0.1:4173', targets: { chromium: chromium(), beta: chrome({ channel: 'beta' }) } }),
        phone: chromium({ emulate: 'Pixel 9' }),
        tablet: edge({ emulate: { viewport: { width: 800, height: 1280 }, deviceScaleFactor: 2, touch: true } }),
      },
      defaultApp: 'web',
      runs: [{ web: 'beta', phone: 'chromium' }],
      secrets: { password: env('TEST_PASSWORD'), code: async () => '123456' },
      testIds: { save: 'save-task', title: 'task-title' },
      tags: ['smoke', 'slow'],
      states: ['signed-in'],
    })
    sameType<keyof typeof config.apps, 'web' | 'phone' | 'tablet'>(true)
    sameType<keyof typeof config.apps.web.targets, 'chromium' | 'beta'>(true)
    sameType<typeof config.apps.web.targets.beta.channel, 'beta'>(true)
    sameType<typeof config.apps.phone.emulate, 'Pixel 9'>(true)
    sameType<typeof config.apps.tablet.emulate.touch, true>(true)
    sameType<typeof config.defaultApp, 'web'>(true)
    sameType<typeof config.secrets.password.env, 'TEST_PASSWORD'>(true)
    sameType<keyof typeof config.secrets, 'password' | 'code'>(true)
    sameType<(typeof config.testIds)[keyof typeof config.testIds], 'save-task' | 'task-title'>(true)
    sameType<(typeof config.tags)[number], 'smoke' | 'slow'>(true)
    sameType<(typeof config.states)[number], 'signed-in'>(true)
  })
})

describe('secret functions', () => {
  // In a project with Node's types or the DOM's, the signal is the project's own AbortSignal, so it can go to fetch.
  test("take a context whose signal is the project's own AbortSignal", async () => {
    const config = defineConfig({
      apps: { web: chromium() },
      secrets: {
        code: async ({ signal }) => {
          signal.throwIfAborted()
          return signal.aborted ? 'never' : 'code-1'
        },
        plain: () => 'written-in-place',
      },
    })
    type Context = Parameters<typeof config.secrets.code>[0]
    sameType<Context['signal'], AbortSignal>(true)
    assert.equal(await config.secrets.code({ signal: new AbortController().signal }), 'code-1')
    const stopped = new AbortController()
    stopped.abort(new Error('Retest stopped waiting.'))
    await assert.rejects(config.secrets.code({ signal: stopped.signal }), { message: 'Retest stopped waiting.' })
  })
})

describe('target constructors', () => {
  test('tag a copy of their options with the browser', () => {
    const options = { headless: false, emulate: 'Pixel 9' } as const
    const target = chromium(options)
    assert.deepEqual(target, { headless: false, emulate: 'Pixel 9', browser: 'chromium' })
    assert.notEqual(target, options)
    assert.deepEqual(options, { headless: false, emulate: 'Pixel 9' })
    assert.deepEqual(chrome({ channel: 'canary' }), { channel: 'canary', browser: 'chrome' })
    assert.deepEqual(edge(), { browser: 'edge' })
    assert.deepEqual(chromium(), { browser: 'chromium' })
  })

  test('the tag wins over a browser key a JavaScript caller passes', () => {
    const target: unknown = Reflect.apply(chrome, undefined, [{ browser: 'firefox' }])
    assert.deepEqual(target, { browser: 'chrome' })
  })

  test('env names the variable and nothing else', () => {
    assert.deepEqual(env('TEST_PASSWORD'), { env: 'TEST_PASSWORD' })
  })

  test('what the constructors make is a valid config', () => {
    const config = defineConfig({
      apps: {
        web: app({ baseUrl: 'http://127.0.0.1:4173', targets: { chromium: chromium({ executablePath: '/opt/chromium/chrome' }), edge: edge() } }),
        phone: chrome({ emulate: 'iPhone 17', baseUrl: 'http://127.0.0.1:4173' }),
      },
      runs: [{ web: 'edge', phone: 'chrome' }],
      secrets: { password: env('TEST_PASSWORD') },
    })
    const result = validateConfig(config, '/work/retest.config.ts')
    assert.equal(result.ok, true, result.ok ? '' : result.failure.message)
  })
})

const typedConfig = `import { app, chromium, defineConfig, env } from '@rehearsal-labs/retest'

type Port = number
const port: Port = 4173

export default defineConfig({
  apps: {
    web: app({ baseUrl: \`http://127.0.0.1:\${port}\`, targets: { stable: chromium({ executablePath: 'bin/chromium' }) } }),
  },
  secrets: { password: env('TEST_PASSWORD') },
  tags: ['smoke'],
})
`

describe('findConfigFile', () => {
  test('finds retest.config.ts in the root, and nothing where there is none', () => {
    const root = tempProject({ [configFileName]: typedConfig })
    assert.equal(findConfigFile(root), join(root, configFileName))
    assert.equal(findConfigFile(tempProject({})), undefined)
  })

  test('resolves a given path against the root, whether or not it exists', () => {
    const root = tempProject({})
    assert.equal(findConfigFile(root, 'config/retest.ci.ts'), join(root, 'config/retest.ci.ts'))
  })
})

describe('loadConfig', () => {
  test('imports a TypeScript config with its types stripped, and validates its default export', async () => {
    const root = tempProject({ [configFileName]: typedConfig })
    const result = await loadConfig(join(root, configFileName))
    assert.ok(result.ok, result.ok ? '' : result.failure.message)
    const web = result.config.apps.get('web')
    assert.equal(web?.baseUrl, 'http://127.0.0.1:4173')
    assert.deepEqual(web?.targets.get('stable'), { name: 'stable', browser: 'chromium', headless: true, executablePath: join(root, 'bin/chromium') })
    assert.equal(result.config.file, join(root, configFileName))
    assert.deepEqual(result.config.tags, ['smoke'])
  })

  test('an invalid config is a usage failure naming the file and the key', async () => {
    const config = `import { chromium, defineConfig } from '@rehearsal-labs/retest'
export default defineConfig({ apps: { web: chromium({ baseUrl: 'localhost:3000' }) } })
`
    const root = tempProject({ [configFileName]: config })
    const filePath = join(root, configFileName)
    const result = await loadConfig(filePath)
    assert.ok(!result.ok)
    assert.equal(result.failure.class, 'usage')
    assert.equal(result.failure.message, `${filePath}: apps.web.baseUrl: expected an http or https URL, received "localhost:3000"`)
    assert.deepEqual(result.failure.details, { key: 'apps.web.baseUrl' })
  })

  test('a file that does not load is a usage failure with the error', async () => {
    const root = tempProject({ [configFileName]: 'export default {\n' })
    const filePath = join(root, configFileName)
    const result = await loadConfig(filePath)
    assert.ok(!result.ok)
    assert.equal(result.failure.class, 'usage')
    assert.ok(result.failure.message.startsWith(`${filePath} could not be loaded: `), result.failure.message)
  })

  test('a config that throws while it loads is a usage failure with its error', async () => {
    const root = tempProject({ [configFileName]: `throw new Error('no environment')\n` })
    const result = await loadConfig(join(root, configFileName))
    assert.ok(!result.ok)
    assert.match(result.failure.message, /could not be loaded: no environment$/)
  })

  test('a config without a default export says how to write one', async () => {
    const root = tempProject({ [configFileName]: `export const config = {}\n` })
    const filePath = join(root, configFileName)
    const result = await loadConfig(filePath)
    assert.deepEqual(result, { ok: false, failure: { class: 'usage', message: `${filePath} has no default export. Write export default defineConfig({ ... }).` } })
  })

  test('a missing file is a usage failure naming it', async () => {
    const filePath = join(tempProject({}), 'missing.config.ts')
    assert.deepEqual(await loadConfig(filePath), { ok: false, failure: { class: 'usage', message: `There is no config file at ${filePath}.` } })
  })
})

// The config loads in Retest's own process, which Node does not start with its TypeScript transformer, so these load
// it through the hooks that call the transformer themselves.
describe('loadConfig with TypeScript beyond type stripping', () => {
  const everydayConfig = `import { chromium, defineConfig } from '@rehearsal-labs/retest'
import { Budget, Target } from '@config/budgets'
import { port } from './settings/port'

const target = new Target('stable', 'bin/chromium')

export default defineConfig({
  apps: { web: chromium({ baseUrl: \`http://127.0.0.1:\${port}\`, executablePath: target.executablePath }) },
  timeouts: { assertion: Budget.Assertion },
})
`

  const budgets = `// The enum and the parameter properties need the transformer, not only type stripping.
export enum Budget {
  Assertion = 3000,
}

export class Target {
  constructor(
    readonly name: string,
    readonly executablePath: string,
  ) {}
}
`

  // The enum above the function moves its lines in what Node runs.
  const stackHelper = `export enum Where {
  Here = 'here',
}

export function stackHere(): string {
  return new Error(Where.Here).stack ?? ''
}
`

  test('a config imports an enum and a class with parameter properties through a tsconfig alias, and a helper without its extension', async () => {
    const root = tempProject({
      'tsconfig.json': '{\n  // read through extends\n  "extends": "./tsconfig.paths.json",\n}\n',
      'tsconfig.paths.json': JSON.stringify({ compilerOptions: { paths: { '@config/*': ['./config/*'] } } }),
      'config/budgets.ts': budgets,
      'settings/port.ts': 'export const port: number = 4173\n',
      [configFileName]: everydayConfig,
    })
    const warnings: string[] = []
    const onWarning = (warning: Error): void => void warnings.push(warning.message)
    process.on('warning', onWarning)
    try {
      const result = await loadConfig(join(root, configFileName))
      assert.ok(result.ok, result.ok ? '' : result.failure.message)
      const web = result.config.apps.get('web')
      assert.equal(web?.baseUrl, 'http://127.0.0.1:4173')
      assert.deepEqual(web?.targets.get('chromium'), { name: 'chromium', browser: 'chromium', headless: true, executablePath: join(root, 'bin/chromium') })
      assert.equal(result.config.timeouts?.assertion, 3000)
      await new Promise((settle) => setImmediate(settle))
    } finally {
      process.off('warning', onWarning)
    }
    assert.deepEqual(warnings, [], "Node's warning that its transformer is experimental is not shown")
  })

  test("a transformed module's stack names its TypeScript lines", async () => {
    const root = tempProject({ 'support/stack.ts': stackHelper })
    const project = useProject({ folder: root, entry: join(root, 'support/stack.ts') })
    assert.ok(project.ok)
    const helper: unknown = await import(pathToFileURL(join(root, 'support/stack.ts')).href)
    assert.ok(typeof helper === 'object' && helper !== null && 'stackHere' in helper && typeof helper.stackHere === 'function')
    const stack: unknown = helper.stackHere()
    assert.equal(typeof stack, 'string')
    assert.match(String(stack), new RegExp(`at (?:Module\\.)?stackHere \\(${escapePattern(join(realpathSync(root), 'support/stack.ts'))}:6:10\\)`), String(stack))
  })

  test('a CommonJS config, a JSX line and a decorator each fail naming the construct and the file', async () => {
    const commonJs = tempProject({ [configFileName]: `const { defineConfig } = require('@rehearsal-labs/retest')\nmodule.exports = defineConfig({ apps: {} })\n` })
    const refused = await loadConfig(join(commonJs, configFileName))
    assert.ok(!refused.ok)
    assert.equal(
      refused.failure.message,
      `${join(commonJs, configFileName)} could not be loaded: retest.config.ts uses require(), so Node loads it as CommonJS. Retest loads test files, the config and TypeScript as ES modules: write import and export, and set "type": "module" in package.json or use the .mts or .mjs extension.`,
    )

    const markup = tempProject({ 'package.json': '{ "type": "module" }', 'support/markup.ts': `const title = 'Tasks'\nexport const view = <h1>{title}</h1>\n`, [configFileName]: `import { view } from './support/markup.ts'\nexport default view\n` })
    const unreadable = await loadConfig(join(markup, configFileName))
    assert.ok(!unreadable.ok)
    assert.equal(unreadable.failure.message, `${join(markup, configFileName)} could not be loaded: Node's TypeScript transformer cannot read support/markup.ts:2: Expression expected.`)

    const decorated = tempProject({
      'package.json': '{ "type": "module" }',
      'support/decorated.ts': `function logged<Value>(value: Value): Value {\n  return value\n}\n\nexport class Tasks {\n  @logged\n  count(): number {\n    return 1\n  }\n}\n`,
      [configFileName]: `import { Tasks } from './support/decorated.ts'\nexport default new Tasks()\n`,
    })
    const decorator = await loadConfig(join(decorated, configFileName))
    assert.ok(!decorator.ok)
    assert.equal(
      decorator.failure.message,
      `${join(decorated, configFileName)} could not be loaded: Invalid or unexpected token. support/decorated.ts:6 has a decorator, which may be the cause: Node cannot run decorators, and Retest does not transform them.`,
    )
  })

  test('a missing export gets the import type hint only when the TypeScript file imported declares it as a type', async () => {
    const typeOnly = tempProject({
      'package.json': '{ "type": "module" }',
      'support/titles.ts': 'export type Title = string\nexport interface Shown { title: Title }\n',
      [configFileName]: `import { Title } from './support/titles.ts'\nconst title: Title = 'x'\nexport default title\n`,
    })
    const hinted = await loadConfig(join(typeOnly, configFileName))
    assert.ok(!hinted.ok)
    assert.match(hinted.failure.message, /does not provide an export named 'Title'\. support\/titles\.ts declares Title only as a type: import it with import type\.$/)

    const missingValue = tempProject({
      'package.json': '{ "type": "module" }',
      'support/titles.ts': 'export type Title = string\n',
      'support/plain.js': 'export const shown = 1\n',
      [configFileName]: `import { hidden } from './support/plain.js'\nexport default { hidden }\n`,
      'package.config.ts': `import { notThere } from '@rehearsal-labs/retest'\nexport default { notThere }\n`,
    })
    const plain = await loadConfig(join(missingValue, configFileName))
    assert.ok(!plain.ok)
    assert.match(plain.failure.message, /does not provide an export named 'hidden'$/, 'nothing is said of a JavaScript module')
    const packaged = await loadConfig(join(missingValue, 'package.config.ts'))
    assert.ok(!packaged.ok)
    assert.match(packaged.failure.message, /does not provide an export named 'notThere'$/, 'nothing is said of a package')
  })

  test('a tsconfig that cannot be read is a usage failure naming it, and the config is never imported', async () => {
    const root = tempProject({
      'tsconfig.json': '{ "compilerOptions": { "paths": { "@config/*": ["./config/*"] } }',
      [configFileName]: `import { writeFileSync } from 'node:fs'\nwriteFileSync(new URL('./imported', import.meta.url), '')\nexport default {}\n`,
    })
    const result = await loadConfig(join(root, configFileName))
    assert.ok(!result.ok)
    assert.equal(result.failure.class, 'usage')
    assert.match(result.failure.message, new RegExp(`^${escapePattern(join(realpathSync(root), 'tsconfig.json'))} is not valid JSON: `))
    assert.equal(existsSync(join(root, 'imported')), false)
  })
})

const webApps = { web: chromium({ baseUrl: 'http://127.0.0.1:4173' }) }
const waiting = { signal: new AbortController().signal }

describe('validateConfig: what it reads', () => {
  test('a target on its own is an app with one target, named after its browser', () => {
    const config = loaded({ apps: { web: { browser: 'chromium' } } })
    assert.equal(config.file, resolve(configPath))
    assert.equal(config.defaultApp, 'web')
    assert.deepEqual([...config.apps.keys()], ['web'])
    const only = config.apps.get('web')
    assert.deepEqual(only && [...only.targets.entries()], [['chromium', { name: 'chromium', headless: true, browser: 'chromium' }]])
    assert.deepEqual(config.runs, [])
    assert.equal(config.secrets.size, 0)
    assert.deepEqual(config.timeouts, {})
    assert.equal('tags' in config || 'states' in config, false)
  })

  test('fills in defaults and makes every path absolute from the config folder', () => {
    const config = loaded(
      defineConfig({
        apps: {
          web: app({
            baseUrl: 'http://127.0.0.1:4173',
            start: { command: 'npm run dev', ready: 'http://127.0.0.1:4173/health', cwd: 'site', timeoutMs: 30_000 },
            targets: {
              local: chromium({ executablePath: '../browsers/chrome', headless: false }),
              beta: chrome({ channel: 'beta' }),
              edge: edge(),
            },
          }),
          phone: chrome({ emulate: 'Pixel 9', start: { command: 'npm run mobile', ready: 'https://127.0.0.1:4200' } }),
          tablet: edge({ emulate: { viewport: { width: 800, height: 1280 }, deviceScaleFactor: 2, touch: true } }),
        },
        defaultApp: 'web',
        timeouts: { action: 500 },
      }),
    )
    const webApp = config.apps.get('web')
    assert.equal(webApp?.baseUrl, 'http://127.0.0.1:4173')
    assert.deepEqual(webApp?.start, { command: 'npm run dev', ready: 'http://127.0.0.1:4173/health', cwd: resolve('/work/site'), timeoutMs: 30_000 })
    assert.deepEqual(webApp?.targets.get('local'), { name: 'local', headless: false, browser: 'chromium', executablePath: resolve('/browsers/chrome') })
    assert.deepEqual(webApp?.targets.get('beta'), { name: 'beta', headless: true, browser: 'chrome', channel: 'beta' })
    assert.deepEqual(webApp?.targets.get('edge'), { name: 'edge', headless: true, browser: 'edge', channel: 'stable' })
    assert.deepEqual(config.apps.get('phone')?.start, { command: 'npm run mobile', ready: 'https://127.0.0.1:4200', cwd: resolve('/work') })
    assert.equal(config.apps.get('phone')?.targets.get('chrome')?.emulate, 'Pixel 9')
    assert.deepEqual(config.apps.get('tablet')?.targets.get('edge')?.emulate, {
      viewport: { width: 800, height: 1280 },
      deviceScaleFactor: 2,
      touch: true,
      isMobile: false,
    })
    assert.equal(config.defaultApp, 'web')
    assert.deepEqual(config.timeouts, { action: 500 })
  })

  test('several apps with none named leave the default app absent', () => {
    const config = loaded({ apps: { owner: chromium(), member: chromium() } })
    assert.equal('defaultApp' in config, false)
  })

  test('keeps runs, tags and states, and reads secrets with their extra origins', async () => {
    const config = loaded({
      apps: { web: app({ targets: { chromium: chromium(), beta: chrome({ channel: 'beta' }) } }), mobile: chrome({ emulate: 'iPhone 17' }) },
      runs: [{ web: 'beta', mobile: 'chrome' }, { mobile: 'chrome', web: 'chromium' }],
      secrets: { password: env('TEST_PASSWORD'), code: async () => '482913' },
      secretOrigins: { password: ['https://auth.example.test', 'http://127.0.0.1:9000/'] },
      testIds: ['save-task'],
      tags: ['smoke', 'slow'],
      states: ['signed-in'],
    })
    assert.deepEqual(config.runs, [{ web: 'beta', mobile: 'chrome' }, { mobile: 'chrome', web: 'chromium' }])
    assert.deepEqual(config.tags, ['smoke', 'slow'])
    assert.deepEqual(config.states, ['signed-in'])
    assert.deepEqual(config.secrets.get('password'), {
      source: { env: 'TEST_PASSWORD' },
      origins: ['https://auth.example.test', 'http://127.0.0.1:9000'],
    })
    const code = config.secrets.get('code')
    assert.deepEqual(code?.origins, [])
    assert.ok(code !== undefined && 'read' in code.source)
    assert.equal(await code.source.read(waiting), '482913')
  })

  test('a proxy is kept as its scheme, host and port, with its bypass rules as given, none by default', () => {
    const config = loaded(
      defineConfig({
        apps: {
          web: app({
            targets: {
              hosted: chromium({ proxy: { server: 'HTTP://Proxy.Local:8080/', bypass: ['<-loopback>', '*.internal', ' localhost '] } }),
              socks: chrome({ proxy: { server: 'socks5://127.0.0.1:1080' } }),
              local: edge({ proxy: { server: 'https://[::1]:8443', bypass: [] } }),
              direct: chromium(),
            },
          }),
          admin: chromium({ proxy: { server: 'socks4://proxy.internal' } }),
        },
        defaultApp: 'web',
      }),
    )
    const targets = config.apps.get('web')?.targets
    assert.deepEqual(targets?.get('hosted')?.proxy, { server: 'http://proxy.local:8080', bypass: ['<-loopback>', '*.internal', ' localhost '] })
    assert.deepEqual(targets?.get('socks')?.proxy, { server: 'socks5://127.0.0.1:1080', bypass: [] })
    assert.deepEqual(targets?.get('local')?.proxy, { server: 'https://[::1]:8443', bypass: [] })
    assert.equal(targets?.get('direct')?.proxy, undefined)
    assert.deepEqual(config.apps.get('admin')?.targets.get('chromium')?.proxy, { server: 'socks4://proxy.internal', bypass: [] })
  })

  test('a key set to undefined counts as absent, at any depth', () => {
    const config = loaded({
      apps: { web: app({ baseUrl: undefined, targets: { beta: chrome({ channel: undefined, emulate: undefined }) } }) },
      defaultApp: undefined,
      tags: undefined,
      timeouts: { action: undefined, test: 3000 },
    })
    assert.deepEqual(config.apps.get('web'), { name: 'web', targets: new Map([['beta', { name: 'beta', headless: true, browser: 'chrome', channel: 'stable' }]]) })
    assert.deepEqual(config.timeouts, { test: 3000 })
  })

  test('names that are also object methods are ordinary names', () => {
    const config = loaded({ apps: { constructor: chromium(), toString: chromium() } })
    assert.deepEqual([...config.apps.keys()], ['constructor', 'toString'])
    assert.equal(config.apps.get('hasOwnProperty'), undefined)
  })
})

describe('validateConfig: what it rejects', () => {
  test('anything but a config object', () => {
    for (const value of [undefined, null, 'web', [], new Map()]) {
      const result = validateConfig(value, 'retest.config.ts')
      assert.equal(result.ok, false)
      if (result.ok) continue
      assert.match(result.failure.message, /^retest\.config\.ts: expected the object defineConfig\(\) returns, received /)
      assert.deepEqual(result.failure.details, { key: '' })
    }
  })

  test('names the config path and the key in a one-problem message', () => {
    const result = validateConfig({ apps: webApps, retry: 2 }, 'config/retest.config.ts')
    assert.deepEqual(result, {
      ok: false,
      failure: { class: 'usage', message: 'config/retest.config.ts: retry: unknown key', details: { key: 'retry' } },
    })
  })

  test('retries is a whole number from 0 to 100, and 0 reads as no retries', () => {
    const loaded = (retries: number): number | undefined => {
      const result = validateConfig({ apps: webApps, retries }, 'retest.config.ts')
      assert.ok(result.ok, JSON.stringify(result))
      return result.config.retries
    }
    assert.deepEqual([loaded(2), loaded(0), loaded(100)], [2, undefined, 100])
    for (const retries of [-1, 1.5, 101, Number.MAX_SAFE_INTEGER + 1, '2']) {
      assert.deepEqual(problems({ apps: webApps, retries }), [`retries: expected a whole number from 0 to 100, received ${typeof retries === 'string' ? '"2"' : retries}`])
    }
  })

  test('lists every problem, each with its key, when there are several', () => {
    const result = validateConfig({ apps: {}, defaultApp: 7, tags: ['and'] }, 'retest.config.ts')
    assert.equal(result.ok, false)
    if (result.ok) return
    assert.equal(
      result.failure.message,
      [
        'retest.config.ts has 3 problems:',
        '  apps: expected at least one app',
        '  defaultApp: expected string, received 7',
        '  tags[0]: "and" cannot be a tag, because --tag reads it as a word',
      ].join('\n'),
    )
    assert.deepEqual(result.failure.details, { key: 'apps' })
  })

  test('apps and their targets', () => {
    assert.deepEqual(problems({}), ['apps: missing required key'])
    assert.deepEqual(problems({ apps: [] }), ['apps: expected object, received array'])
    assert.deepEqual(problems({ apps: { 'my app': chromium(), '9lives': chromium() } }), [
      'apps["my app"]: expected a name of letters, digits, "_" and "-" that starts with a letter, received "my app"',
      'apps["9lives"]: expected a name of letters, digits, "_" and "-" that starts with a letter, received "9lives"',
    ])
    assert.deepEqual(problems({ apps: JSON.parse('{"__proto__":{"browser":"chromium"}}') }), [
      'apps.__proto__: expected a name of letters, digits, "_" and "-" that starts with a letter, received "__proto__"',
    ])
    assert.deepEqual(problems({ apps: { web: app({ targets: {} }) } }), ['apps.web.targets: expected at least one target'])
    assert.deepEqual(problems({ apps: { web: { targets: [] } } }), ['apps.web.targets: expected object, received array'])
    assert.deepEqual(problems({ apps: { web: { targets: { chromium: chromium() }, target: 1 } } }), ['apps.web.target: unknown key'])
    assert.deepEqual(problems({ apps: { web: { browser: 'safari' } } }), [
      'apps.web.browser: expected one of "chromium", "chrome", "edge", "firefox", "webkit", "electron", received "safari"',
    ])
    assert.deepEqual(problems({ apps: { web: { baseUrl: 'http://127.0.0.1:4173' } } }), ['apps.web.browser: missing required key'])
    assert.deepEqual(problems({ apps: { web: { targets: { beta: { browser: 'chrome', channel: 'nightly' } } } } }), [
      'apps.web.targets.beta.channel: expected one of "stable", "beta", "dev", "canary", received "nightly"',
    ])
    assert.deepEqual(problems({ apps: { web: { browser: 'chrome', executablePath: '/opt/chrome' } } }), ['apps.web.executablePath: unknown key'])
    assert.deepEqual(problems({ apps: { web: chromium({ executablePath: '' }) } }), ['apps.web.executablePath: expected a path, received ""'])
  })

  test('app settings belong to the app, never to a target inside it', () => {
    const inside = { targets: { beta: { ...chrome({ channel: 'beta' }), baseUrl: 'http://127.0.0.1:4173', start: { command: 'x', ready: 'http://x' } } } }
    assert.deepEqual(problems({ apps: { web: inside } }), [
      'apps.web.targets.beta.baseUrl: baseUrl belongs to the app, not to one of its targets',
      'apps.web.targets.beta.start: start belongs to the app, not to one of its targets',
    ])
  })

  test('base URLs and the start command', () => {
    // Found in the milestone 2 review: a target with a wrong setting hid the checks of its base URL and start.
    assert.deepEqual(problems({ apps: { web: { ...chromium({ baseUrl: 'localhost:3000', start: { command: ' ', ready: 'x' } }), headless: 'yes' } } }), [
      'apps.web.baseUrl: expected an http or https URL, received "localhost:3000"',
      'apps.web.start.command: expected a command, received " "',
      'apps.web.start.ready: expected an http or https URL, received "x"',
      'apps.web.headless: expected boolean, received "yes"',
    ])
    assert.deepEqual(problems({ apps: { web: chromium({ baseUrl: 'localhost:3000' }) } }), [
      'apps.web.baseUrl: expected an http or https URL, received "localhost:3000"',
    ])
    assert.deepEqual(problems({ apps: { web: chromium({ baseUrl: 'file:///tmp/index.html' }) } }), [
      'apps.web.baseUrl: expected an http or https URL, received "file:///tmp/index.html"',
    ])
    const start = { command: '  ', ready: 'ftp://127.0.0.1', cwd: '', timeoutMs: maxTimeout + 1 }
    assert.deepEqual(problems({ apps: { web: chromium({ start }) } }), [
      'apps.web.start.command: expected a command, received "  "',
      'apps.web.start.ready: expected an http or https URL, received "ftp://127.0.0.1"',
      'apps.web.start.cwd: expected a folder, received ""',
      `apps.web.start.timeoutMs: expected integer <= ${maxTimeout}, received ${maxTimeout + 1}`,
    ])
    assert.deepEqual(problems({ apps: { web: { browser: 'chromium', start: { command: 'npm run dev' } } } }), ['apps.web.start.ready: missing required key'])
  })

  test('emulation: an unknown device names the nearest known one, and a screen of your own is checked', () => {
    // Playwright's table names the devices (C-076, tests/unit/config-targets-devices.test.ts).
    assert.deepEqual(problems({ apps: { phone: { browser: 'chromium', emulate: 'Pixel 99' } } }), [
      'apps.phone.emulate: expected one of Playwright\'s devices, such as "Pixel 7", or an object, received "Pixel 99". Did you mean "Pixel 9"?',
    ])
    assert.deepEqual(problems({ apps: { phone: { browser: 'chromium', emulate: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 3 } } } }), [
      'apps.phone.emulate.touch: missing required key',
    ])
    const flat = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 0, touch: true, userAgent: '' }
    assert.deepEqual(problems({ apps: { phone: { browser: 'chromium', emulate: flat } } }), [
      'apps.phone.emulate.deviceScaleFactor: expected number > 0, received 0',
      'apps.phone.emulate.userAgent: expected a user agent, received ""',
    ])
    const wide = { viewport: { width: 390.5, height: 0 }, deviceScaleFactor: 3, touch: true, hasTouch: true }
    assert.deepEqual(problems({ apps: { phone: { browser: 'chromium', emulate: wide } } }), [
      'apps.phone.emulate.viewport.width: expected integer >= 1, received 390.5',
      'apps.phone.emulate.viewport.height: expected integer >= 1, received 0',
      'apps.phone.emulate.hasTouch: unknown key',
    ])
  })

  test('a proxy: an address of one of four schemes with a host, never a user name or password, and one rule per bypass entry', () => {
    const at = (proxy: unknown): string[] => problems({ apps: { web: { browser: 'chromium', proxy } } })
    const rawSignIn = "Raw Playwright access has a proxy's sign-in: give the test { raw: true } and call page.raw()."
    const signIn = `apps.web.proxy.server: holds a user name or password, and Retest does not sign in to a proxy. Give the address alone, of a proxy that needs no sign-in. ${rawSignIn}`
    for (const server of ['http://ada:hunter2@proxy.local:8080', 'socks5://ada:hunter2@127.0.0.1:1080', 'http://hunter2@proxy.local', 'https://:hunter2@proxy.local']) {
      assert.deepEqual(at({ server }), [signIn], server)
    }
    const address = 'apps.web.proxy.server: expected a proxy address such as http://127.0.0.1:8080: the scheme http, https, socks4 or socks5, and a host'
    for (const server of ['ftp://proxy.local', 'proxy.local:8080', 'ada:hunter2@proxy.local:8080', 'http://proxy.local/hunter2', 'http://proxy.local:8080?key=hunter2', 'http://proxy.local#hunter2', 'socks5://', 'socks5:///hunter2', 'direct://', '']) {
      assert.deepEqual(at({ server }), [address], server)
    }
    assert.deepEqual(at('http://ada:hunter2@proxy.local:8080'), ["apps.web.proxy: expected an object such as { server: 'http://127.0.0.1:8080' }, received a string"])
    assert.deepEqual(at({ server: 'http://proxy.local:8080', bypass: ['', ' ', 'a.test;b.test', 'ok.test'] }), [
      'apps.web.proxy.bypass[0]: expected a rule such as localhost or *.internal, received ""',
      'apps.web.proxy.bypass[1]: expected a rule such as localhost or *.internal, received " "',
      'apps.web.proxy.bypass[2]: expected one rule, received "a.test;b.test". List each rule on its own',
    ])
    assert.deepEqual(at({ bypass: [] }), ['apps.web.proxy.server: missing required key'])
    assert.deepEqual(at({ server: 8080 }), ['apps.web.proxy.server: expected string, received 8080'])
    assert.deepEqual(at({ server: 'http://proxy.local:8080', bypass: 'localhost' }), ['apps.web.proxy.bypass: expected array, received "localhost"'])
    // C-081 stays out: Playwright's username and password are each refused by name, with the raw-access sentence, and
    // neither value is quoted.
    const refusedSignIn = `is refused: Retest does not sign in to a proxy, so every request through a proxy that asks for a sign-in fails. Give a proxy that needs no sign-in. ${rawSignIn}`
    const named = at({ server: 'http://proxy.local:8080', username: 'ada', password: 'hunter2' })
    assert.deepEqual(named, [`apps.web.proxy.username: ${refusedSignIn}`, `apps.web.proxy.password: ${refusedSignIn}`])
    assert.ok(named.every((line) => !line.includes('hunter2') && !line.includes('ada')), 'no value is quoted')
    assert.deepEqual(at({ server: 'http://proxy.local:8080', password: 'hunter2', bypass: [''] }), [
      `apps.web.proxy.password: ${refusedSignIn}`,
      'apps.web.proxy.bypass[0]: expected a rule such as localhost or *.internal, received ""',
    ])
    assert.deepEqual(problems({ apps: { web: app({ targets: { hosted: { browser: 'chrome', proxy: { server: 'http://ada:hunter2@p.local' } } } }) } }), [
      `apps.web.targets.hosted.proxy.server: holds a user name or password, and Retest does not sign in to a proxy. Give the address alone, of a proxy that needs no sign-in. ${rawSignIn}`,
    ])
  })

  test('no problem with a proxy quotes its address, which may hold a password', () => {
    const servers = ['http://ada:hunter2@proxy.local:8080', 'ada:hunter2@proxy.local:8080', 'ftp://ada:hunter2@p', 'http://p/hunter2', 'socks9://ada:hunter2@p']
    const found = [
      ...servers.flatMap((server) => problems({ apps: { web: { browser: 'chromium', proxy: { server } } } })),
      ...servers.flatMap((server) => problems({ apps: { web: { browser: 'chromium', proxy: server } } })),
    ]
    assert.equal(found.length, servers.length * 2)
    for (const line of found) assert.equal(line.includes('hunter2') || line.includes('ada'), false, line)
  })

  test('the default app must be an app', () => {
    assert.deepEqual(problems({ apps: { web: chromium(), phone: chromium() }, defaultApp: 'admin' }), [
      'defaultApp: expected one of "web", "phone", received "admin"',
    ])
    assert.deepEqual(problems({ apps: { web: { browser: 'safari' } }, defaultApp: 'web' }), [
      'apps.web.browser: expected one of "chromium", "chrome", "edge", "firefox", "webkit", "electron", received "safari"',
    ])
  })

  test('runs name apps and their targets, once each', () => {
    const apps = { web: app({ targets: { chromium: chromium(), beta: chrome({ channel: 'beta' }) } }), mobile: chrome({ emulate: 'Pixel 9' }) }
    assert.deepEqual(problems({ apps, runs: [{}] }), ['runs[0]: expected at least one app'])
    assert.deepEqual(problems({ apps, runs: [{ admin: 'chromium' }] }), ['runs[0].admin: unknown app, expected one of "web", "mobile"'])
    assert.deepEqual(problems({ apps, runs: [{ web: 'edge', mobile: 'chrome' }] }), [
      'runs[0].web: expected one of "chromium", "beta", received "edge"',
    ])
    assert.deepEqual(problems({ apps, runs: [{ web: 'beta', mobile: 'chrome' }, { mobile: 'chrome', web: 'beta' }] }), ['runs[1]: repeats runs[0]'])
    assert.deepEqual(problems({ apps, runs: { web: 'beta' } }), ['runs: expected array, received object'])
    assert.deepEqual(problems({ apps, runs: [{ web: 1 }] }), ['runs[0].web: expected string, received 1'])
  })

  test('secrets name where their value comes from, and a misplaced value is never shown', () => {
    const shown = problems({ apps: webApps, secrets: { password: 'hunter2', pin: 4821, list: ['a'] } })
    assert.deepEqual(shown, [
      'secrets.password: expected env("NAME") or a function that returns the secret, received string',
      'secrets.pin: expected env("NAME") or a function that returns the secret, received number',
      'secrets.list: expected env("NAME") or a function that returns the secret, received array',
    ])
    assert.equal(shown.join('\n').includes('hunter2') || shown.join('\n').includes('4821'), false)
    assert.deepEqual(problems({ apps: webApps, secrets: 'hunter2' }), ['secrets: expected object, received string'])
    assert.deepEqual(problems({ apps: webApps, secrets: { password: env('TEST PASSWORD') } }), [
      'secrets.password.env: expected an environment variable name, received "TEST PASSWORD"',
    ])
    assert.deepEqual(problems({ apps: webApps, secrets: { password: { env: 'A', value: 'hunter2' } } }), ['secrets.password.value: unknown key'])
    assert.deepEqual(problems({ apps: webApps, secrets: { 'my password': env('A') } }), [
      'secrets["my password"]: expected a name of letters, digits, "_" and "-" that starts with a letter, received "my password"',
    ])
  })

  test('secret origins belong to a declared secret and are origins', () => {
    const secrets = { password: env('TEST_PASSWORD') }
    assert.deepEqual(problems({ apps: webApps, secrets, secretOrigins: { token: ['https://auth.example.test'] } }), [
      'secretOrigins.token: unknown secret, expected "password"',
    ])
    assert.deepEqual(problems({ apps: webApps, secretOrigins: { token: [] } }), ['secretOrigins.token: unknown secret, the config declares no secrets'])
    const origins = ['https://auth.example.test/login', 'auth.example.test', 'https://ada@auth.example.test', 'ftp://example.test', 'https://example.test?x=1']
    assert.deepEqual(
      problems({ apps: webApps, secrets, secretOrigins: { password: origins } }),
      origins.map((origin, index) => `secretOrigins.password[${index}]: expected an origin such as https://example.com, received ${JSON.stringify(origin)}`),
    )
    assert.deepEqual(problems({ apps: webApps, secrets, secretOrigins: { password: 'https://auth.example.test' } }), [
      'secretOrigins.password: expected array, received "https://auth.example.test"',
    ])
  })

  // A bundle id cannot be told from a host name by its letters, and an installed app's id is read only at run time.
  test('with a native app, a dotted name is a bundle id unless it is surely a host, and every entry is named at its own index', () => {
    const secrets = { password: env('TEST_PASSWORD') }
    const phone = { platform: 'ios-simulator', appPath: 'TaskPhone.app', device: 'iPhone 17', runtime: '26.5' }
    const desk = { platform: 'macos', appPath: 'TaskDesk.app' }
    // The shape of the native fixtures' configs: bundle ids beside the service's origin, with a web app on that service.
    const fixture = loaded({
      apps: { phone, desk, web: chrome({ baseUrl: 'http://127.0.0.1:4100' }) },
      secrets,
      secretOrigins: { password: ['dev.retest.fixtures.taskphone', 'http://127.0.0.1:4100', 'dev.retest.fixtures.taskdesk', 'auth.example.test'] },
    })
    assert.deepEqual(fixture.secrets.get('password')?.origins, ['http://127.0.0.1:4100', 'dev.retest.fixtures.taskphone', 'dev.retest.fixtures.taskdesk', 'auth.example.test'])
    assert.deepEqual(
      problems({ apps: { phone, web: chrome({ baseUrl: 'https://example.com/app' }) }, secrets, secretOrigins: { password: ['dev.retest.fixtures.taskphone', 'Example.com', '10.0.0.5', 'not an origin', 'https://auth.example.test/login'] } }),
      [
        'secretOrigins.password[1]: expected an origin such as https://example.com, received "Example.com", the host of the base URL of apps.web rather than a bundle id',
        'secretOrigins.password[2]: expected an origin such as http://10.0.0.5, received "10.0.0.5", an IP address rather than a bundle id',
        'secretOrigins.password[3]: expected an origin such as https://example.com, received "not an origin"',
        'secretOrigins.password[4]: expected an origin such as https://example.com, received "https://auth.example.test/login"',
      ],
    )
    assert.deepEqual(problems({ apps: { phone }, secrets, secretOrigins: { password: ['dev.retest.fixtures.taskphone', 7] } }), ['secretOrigins.password[1]: expected string, received 7'])
  })

  test('test ids, tags, states and timeouts', () => {
    assert.deepEqual(problems({ apps: webApps, testIds: { save: 1 } }), ['testIds.save: expected string, received 1'])
    assert.deepEqual(problems({ apps: webApps, testIds: 'save-task' }), ['testIds: expected object or array, received "save-task"'])
    // C-004: the attribute test ids are read from goes into a selector, so it is a plain attribute name.
    assert.equal(loaded({ apps: webApps, testIdAttribute: 'data-test' }).testIdAttribute, 'data-test')
    assert.equal(loaded({ apps: webApps, testIdAttribute: 'data-testid' }).testIdAttribute, undefined)
    assert.equal(loaded({ apps: webApps }).testIdAttribute, undefined)
    assert.deepEqual(problems({ apps: webApps, testIdAttribute: 3 }), ['testIdAttribute: expected string, received 3'])
    for (const name of ['data-test"]', 'data test', 'data>>x', 'data/**/x', '']) {
      assert.deepEqual(problems({ apps: webApps, testIdAttribute: name }), [`testIdAttribute: expected a plain attribute name of letters, digits, - and _, such as 'data-test', received ${JSON.stringify(name)}`], name)
    }
    assert.deepEqual(problems({ apps: webApps, tags: ['smoke', 'or', 'not', 'smoke', 'two words'] }), [
      'tags[3]: repeats tags[0]',
      'tags[4]: expected a name of letters, digits, "_" and "-" that starts with a letter, received "two words"',
      'tags[1]: "or" cannot be a tag, because --tag reads it as a word',
      'tags[2]: "not" cannot be a tag, because --tag reads it as a word',
    ])
    assert.deepEqual(problems({ apps: webApps, states: ['signed-in', 'signed-in'] }), ['states[1]: repeats states[0]'])
    assert.deepEqual(problems({ apps: webApps, timeouts: { acton: 5, test: 0, action: maxTimeout + 1 } }), [
      'timeouts.test: expected integer >= 1, received 0',
      'timeouts.acton: unknown key',
    ])
    assert.deepEqual(problems({ apps: webApps, timeouts: { action: maxTimeout + 1 } }), [
      `timeouts.action: expected integer <= ${maxTimeout}, received ${maxTimeout + 1}`,
    ])
  })

  test('a config that refers to itself still ends', () => {
    const tags: unknown[] = ['smoke']
    tags.push(tags)
    const target: Record<string, unknown> = { browser: 'chromium' }
    target['self'] = target
    assert.deepEqual(problems({ apps: { web: target }, tags }), [
      'apps.web.self: unknown key',
      'tags[1]: expected string, received array',
    ])
  })
})

describe('function secrets', () => {
  test('are called on each use, and give only non-empty text', async () => {
    let calls = 0
    const config = loaded({
      apps: webApps,
      secrets: {
        code: () => `code-${++calls}`,
        empty: async () => '',
        number: () => 482913,
        broken: () => Promise.reject(new Error('The vault is locked.')),
      },
    })
    const read = (name: string): Promise<string> => {
      const source = config.secrets.get(name)?.source
      assert.ok(source !== undefined && 'read' in source, name)
      return source.read(waiting)
    }
    assert.equal(await read('code'), 'code-1')
    assert.equal(await read('code'), 'code-2')
    await assert.rejects(read('empty'), { name: 'TypeError', message: 'The function for secret "empty" returned an empty string, not the secret\'s text.' })
    await assert.rejects(read('number'), { name: 'TypeError', message: 'The function for secret "number" returned number, not the secret\'s text.' })
    await assert.rejects(read('broken'), { message: 'The vault is locked.' })
  })

  // A function that waits on a network or an inbox can give up once Retest has stopped waiting for it.
  test('are called with the signal of each read, and nothing more', async () => {
    const calls: unknown[][] = []
    const config = loaded({
      apps: webApps,
      secrets: {
        code: (...args: unknown[]) => {
          calls.push(args)
          return 'code-1'
        },
      },
    })
    const source = config.secrets.get('code')?.source
    assert.ok(source !== undefined && 'read' in source)
    const reading = new AbortController()
    assert.equal(await source.read({ signal: reading.signal }), 'code-1')
    assert.equal(calls.length, 1)
    const [[context, ...rest] = []] = calls
    assert.deepEqual(rest, [])
    assert.ok(isPlainObject(context))
    assert.equal(context['signal'], reading.signal)
  })
})

describe('recording and pixels settings', () => {
  const recordingApps = ['web', 'desk']
  const allowed = new Map<string, typeof defaultAppPixelRules>()

  function readRec(value: unknown, pixels = allowed): { settings: ReturnType<typeof readRecording>; issues: string[] } {
    const found = new Problems()
    const settings = readRecording(value, found, recordingApps, pixels)
    return { settings, issues: found.issues.map(({ key, message }) => `${key}: ${message}`) }
  }

  describe('the recording block', () => {
    test('is absent unless written, and its defaults record nothing', () => {
      assert.equal(readRec(undefined).settings, undefined)
      assert.deepEqual(readRec({}).settings, { record: false, nativeWithholding: false, apps: new Map(), required: false, keep: 'all', fps: 10, size: { width: 1280, height: 720 } })
      assert.equal(defaultRecordingSettings.record, false)
      assert.equal(recordsApp(defaultRecordingSettings, 'web', allowed), false)
    })

    test('records the run, and an app named on its own overrides it either way', () => {
      const { settings } = readRec({ record: true, apps: { desk: false } })
      assert.ok(settings !== undefined)
      assert.equal(recordsApp(settings, 'web', allowed), true)
      assert.equal(recordsApp(settings, 'desk', allowed), false)
      const one = readRec({ apps: { desk: true } }).settings
      assert.ok(one !== undefined)
      assert.equal(recordsApp(one, 'web', allowed), false)
      assert.equal(recordsApp(one, 'desk', allowed), true)
    })

    test('never records an app whose pixel rules forbid recordings, and refuses to name one', () => {
      const pixels = new Map([['desk', { screenshots: 'allowed' as const, recordings: 'never' as const }]])
      const { settings } = readRec({ record: true }, pixels)
      assert.ok(settings !== undefined)
      assert.equal(recordsApp(settings, 'desk', pixels), false)
      assert.equal(recordsApp(settings, 'web', pixels), true)
      assert.deepEqual(readRec({ apps: { desk: true } }, pixels).issues, ['recording.apps.desk: cannot be true while pixels.desk.recordings is never'])
    })

    test('refuses evidence required while nothing is recorded', () => {
      assert.deepEqual(readRec({ required: true }).issues, ['recording.required: cannot be true while no app is recorded'])
      assert.equal(readRec({ required: true, apps: { web: true } }).settings?.required, true)
    })

    test('names every key at fault', () => {
      const { settings, issues } = readRec({ record: 'yes', apps: { phone: true }, keep: 'some', fps: 60, size: { width: 1281, height: 8 }, extra: 1 })
      assert.equal(settings, undefined)
      const keys = issues.map((line) => line.slice(0, line.indexOf(':')))
      assert.deepEqual(keys.sort(), ['recording.apps.phone', 'recording.extra', 'recording.fps', 'recording.keep', 'recording.record', 'recording.size.height'])
      assert.ok(issues.includes('recording.fps: expected integer <= 30, received 60'), issues.join('\n'))
      assert.ok(issues.includes('recording.apps.phone: unknown app, expected one of "web", "desk"'), issues.join('\n'))
    })

    test("takes an even size within the media process's bounds", () => {
      assert.deepEqual(readRec({ size: { width: 800, height: 600 } }).settings?.size, { width: 800, height: 600 })
      assert.deepEqual(readRec({ size: { width: 801, height: 600 } }).issues, ['recording.size.width: expected an even number, since video encoders need one, received 801'])
      assert.deepEqual(readRec({ size: { width: 8192, height: 600 } }).issues, ['recording.size.width: expected integer <= 4096, received 8192'])
    })

    test("a host block replaces the config's whole, and one that cannot be read is a usage failure", () => {
      const configured = readRec({ record: true }).settings
      const inherited = resolveRecording(undefined, configured, recordingApps, allowed)
      assert.ok(inherited.ok)
      assert.equal(inherited.settings, configured)
      const replaced = resolveRecording({ record: false }, configured, recordingApps, allowed)
      assert.ok(replaced.ok)
      assert.equal(replaced.settings.record, false)
      const refused = resolveRecording({ fps: 0 }, configured, recordingApps, allowed)
      assert.ok(!refused.ok)
      assert.equal(refused.failure.class, 'usage')
      assert.match(refused.failure.message, /^RunOptions\.recording has a problem: recording\.fps: /)
    })
  })

  describe('native withholding settings', () => {
    test('keeps native pixels by default and validates the opt-in even with recording off', () => {
      assert.equal(readRec({}).settings?.nativeWithholding, false)
      assert.equal(defaultRecordingSettings.nativeWithholding, false)
      assert.equal(readRec({ nativeWithholding: true }).settings?.nativeWithholding, true)
      assert.deepEqual(readRec({ nativeWithholding: 'true' }).issues, ['recording.nativeWithholding: expected boolean, received "true"'])
    })

    test('the environment overrides the selected recording block and refuses invalid values', () => {
      for (const [value, expected] of [['true', true], ['false', false]] as const) {
        const resolved = resolveRecording(undefined, readRec({ record: true, nativeWithholding: !expected }).settings, recordingApps, allowed, { RETEST_NATIVE_WITHHOLDING: value })
        assert.ok(resolved.ok)
        assert.equal(resolved.settings.nativeWithholding, expected)
        assert.equal(resolved.settings.record, true)
      }
      const enabled = resolveRecording(undefined, undefined, recordingApps, allowed, { RETEST_NATIVE_WITHHOLDING: 'true' })
      assert.ok(enabled.ok)
      assert.equal(enabled.settings.record, false)
      assert.equal(enabled.settings.nativeWithholding, true)
      for (const value of ['', 'on', 'off', '1', 'TRUE']) {
        const refused = resolveRecording(undefined, undefined, recordingApps, allowed, { RETEST_NATIVE_WITHHOLDING: value })
        assert.ok(!refused.ok)
        assert.equal(refused.failure.class, 'usage')
        assert.equal(refused.failure.details?.['key'], 'RETEST_NATIVE_WITHHOLDING')
      }
    })
  })

  describe('the pixels block', () => {
    test("reads each app's rules and refuses an app the config lacks", () => {
      const found = new Problems()
      const pixels = readPixels({ web: { screenshots: 'never' }, phone: { recordings: 'never' } }, found, recordingApps)
      assert.deepEqual(pixels?.get('web'), { screenshots: 'never', recordings: 'allowed' })
      assert.deepEqual(found.issues.map(({ key }) => key), ['pixels.phone'])
    })
  })

  describe('a config with recording and pixels', () => {
    test('loads both, and a config without them has neither', () => {
      const base = { apps: { web: { browser: 'chromium', baseUrl: 'http://127.0.0.1:4173' } } }
      const plain = validateConfig(base, 'retest.config.ts')
      assert.ok(plain.ok)
      assert.equal(plain.config.recording, undefined)
      assert.equal(plain.config.pixels, undefined)
      const recorded = validateConfig({ ...base, recording: { record: true, required: true, keep: 'failures' }, pixels: { web: { screenshots: 'never' } } }, 'retest.config.ts')
      assert.ok(recorded.ok, recorded.ok ? '' : recorded.failure.message)
      assert.equal(recorded.config.recording?.record, true)
      assert.equal(recorded.config.recording?.keep, 'failures')
      assert.deepEqual(recorded.config.pixels?.get('web'), { screenshots: 'never', recordings: 'allowed' })
    })

    test('refuses a recording block that names an unknown app, at load', () => {
      const refused = validateConfig({ apps: { web: { browser: 'chromium' } }, recording: { apps: { phone: true } } }, 'retest.config.ts')
      assert.ok(!refused.ok)
      assert.match(refused.failure.message, /recording\.apps\.phone: unknown app/)
    })
  })
})

describe('the viewport key', () => {
  test('a viewport alone is a custom emulation with no touch screen and a pixel ratio of 1', () => {
    const result = validateConfig({ apps: { web: chromium({ viewport: { width: 1280, height: 720 } }) } }, configPath)
    assert.ok(result.ok, result.ok ? '' : result.failure.message)
    assert.deepEqual(result.config.apps.get('web')?.targets.get('chromium')?.emulate, {
      viewport: { width: 1280, height: 720 },
      deviceScaleFactor: 1,
      touch: false,
      isMobile: false,
    })
  })

  test('a viewport needs a whole width and height in pixels', () => {
    assert.deepEqual(problems({ apps: { web: { browser: 'chromium', viewport: { width: 0, height: 720 } } } }), [
      'apps.web.viewport.width: expected integer >= 1, received 0',
    ])
    assert.deepEqual(problems({ apps: { web: { browser: 'chromium', viewport: { width: 1280 } } } }), ['apps.web.viewport.height: missing required key'])
  })

  test('viewport and emulate together are refused, since both set the screen', () => {
    // Written as a JavaScript caller would, since the types refuse it before it runs.
    assert.deepEqual(problems({ apps: { web: { browser: 'edge', emulate: 'Pixel 9', viewport: { width: 1280, height: 720 } } } }), [
      'apps.web.viewport: emulate already sets the screen, so give viewport or emulate, not both',
    ])
  })

  test('a native app takes no viewport', () => {
    assert.deepEqual(problems({ apps: { mac: { platform: 'macos', appPath: 'Tasks.app', viewport: { width: 800, height: 600 } } } }), [
      'apps.mac.viewport: unknown key',
    ])
  })
})

describe('the locks key', () => {
  test('lists the locks tests may hold, by name', () => {
    const result = validateConfig({ apps: { web: chromium() }, locks: ['inbox', 'staging-account'] }, configPath)
    assert.ok(result.ok, result.ok ? '' : result.failure.message)
    assert.deepEqual(result.config.locks, ['inbox', 'staging-account'])
  })

  test('is absent when the config does not list it', () => {
    const result = validateConfig({ apps: { web: chromium() } }, configPath)
    assert.ok(result.ok)
    assert.equal(result.config.locks, undefined)
  })

  test('names follow the rules of tags and states, each once', () => {
    assert.deepEqual(problems({ apps: { web: chromium() }, locks: ['inbox', 'inbox', '1st'] }), [
      'locks[1]: repeats locks[0]',
      'locks[2]: expected a name of letters, digits, "_" and "-" that starts with a letter, received "1st"',
    ])
    assert.deepEqual(problems({ apps: { web: chromium() }, locks: 'inbox' }), ['locks: expected array, received "inbox"'])
  })
})

describe('continuous integration', () => {
  test('CI set to anything but nothing, 0 or false means a CI run', () => {
    assert.equal(isContinuousIntegration({ CI: 'true' }), true)
    assert.equal(isContinuousIntegration({ CI: '1' }), true)
    assert.equal(isContinuousIntegration({}), false)
    assert.equal(isContinuousIntegration({ CI: '' }), false)
    assert.equal(isContinuousIntegration({ CI: '0' }), false)
    assert.equal(isContinuousIntegration({ CI: ' False ' }), false)
  })

  const root = projectFolder()
  async function runWith(environment: Record<string, string>, args: readonly string[] = []) {
    const fake = fakeCli({ cwd: root, env: environment, runFiles: playing(passingRun(root)) })
    const code = await fake.cli(['run', file, '--browser', browserPath, '--output', join('out', String(Math.random())), ...args])
    return { code, options: fake.runs[0]?.options, stderr: fake.stderr.text }
  }

  test('a run in CI forbids test.only, saying how to allow it', async () => {
    const { options } = await runWith({ CI: 'true' })
    assert.equal(options?.forbidOnly, onlyInContinuousIntegration)
    assert.equal(onlyInContinuousIntegration, 'CI is set: remove test.only, or pass --allow-only to run it anyway.')
  })

  test('--allow-only lets a CI run narrow, and outside CI nothing forbids it', async () => {
    assert.equal((await runWith({ CI: 'true' }, ['--allow-only'])).options?.forbidOnly, undefined)
    assert.equal((await runWith({})).options?.forbidOnly, undefined)
    assert.equal((await runWith({ CI: 'false' })).options?.forbidOnly, undefined)
  })
})
