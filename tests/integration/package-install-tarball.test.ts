import type { TestContext } from 'node:test'
import type { FixtureProxy } from '../fixtures/proxy/server.ts'
import type { TaskApp, TaskAppOptions } from '../fixtures/task-app/server.ts'
import type { Failure } from '../../src/protocol/failures.ts'
import type { HostRun, Packed, StartedRun } from './cli-harness.ts'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { PROXY_HEADER, startProxy } from '../fixtures/proxy/server.ts'
import { TASK_APP_PASSWORD } from '../fixtures/task-app/sign-in.ts'
import { readSkill, skillDestinations } from '../../src/cli/init/skill.ts'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import { relativePosixPath } from '../../src/shared/posix-path.ts'
import { openApp } from './browser-harness.ts'
import {
  assertReleased,
  assertStdoutIsEvents,
  assertSucceeded,
  childLog,
  compilers,
  environmentOutsideJob,
  eventsOf,
  filesHolding,
  finishHost,
  installedRetest,
  installPacked,
  linkNodeTypes,
  onlyEvent,
  packRetest,
  readFinishedRun,
  repositoryRoot,
  resultOf,
  RetestProcess,
  runCli,
  runProgram,
  runProject,
  runRetest,
  startHost,
  testNamed,
  textHolds,
  typecheck,
  writeFiles,
  writeProject,
} from './cli-harness.ts'

// Packed tarball verification outside the repository (sharing one packRetest() build):
// subpath exports, `retest init`, registered consumer TypeScript 6 & 7 typechecking and CLI/programmatic runs,
// wave-1 type exports & key/choice/scroll CLI execution, host-style runner (examples/host/host.ts), and examples/tasks.

const packageName = 'retest'
const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`

function snapshot(root: string): Record<string, string> {
  const files = readdirSync(root, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile())
  const kept = files.map((entry) => relativePosixPath(root, join(entry.parentPath, entry.name))).filter((path) => !path.startsWith('node_modules'))
  return Object.fromEntries(kept.sort().map((path) => [path, readFileSync(join(root, path), 'utf8')]))
}

const consumerConfig = `import { chrome, defineConfig, env } from '${packageName}'

const baseUrl = process.env['TASK_APP_URL'] ?? 'http://127.0.0.1:4173'

const config = defineConfig({
  apps: { web: chrome({ baseUrl }), admin: chrome({ baseUrl }) },
  defaultApp: 'web',
  secrets: { password: env('TASK_APP_PASSWORD') },
  tags: ['smoke'],
  states: ['signed-in'],
})

export default config

declare module '${packageName}' {
  interface Register {
    config: typeof config
  }
}
`

const signInTests = `import { expect, secret, test } from '${packageName}'

test.setup('signed-in', async ({ page }) => {
  await page.goto('/login')
  await page.getByLabel('User name').fill('alice')
  await page.getByLabel('Password').fill(secret('password'))
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.getByTestId('account')).toHaveText('Signed in as alice')
})

test('starts signed in', { state: 'signed-in', tags: ['smoke'] }, async ({ page }) => {
  await page.goto('/account')
  await expect(page.getByTestId('account')).toHaveText('Signed in as alice')
})
`

const roleTests = `import { expect, test } from '${packageName}'

test('keeps each role apart', { apps: ['web', 'admin'], state: { web: 'signed-in' } }, async ({ web, admin }) => {
  await web.goto('/account')
  await admin.goto('/account')
  await expect(web.getByTestId('account')).toHaveText('Signed in as alice')
  await expect(admin.getByTestId('account')).toHaveText('Signed out')
})
`

const programmaticRun = `import type { Reporter, RunOptions } from '${packageName}/runner'
import type { RetestEvent } from '${packageName}/protocol'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { chrome, defineConfig } from '${packageName}'
import { eventSchemaUrl, parse, resultSchemaUrl, retestEventSchema, runResultSchema } from '${packageName}/protocol'
import { runFiles, validateConfig } from '${packageName}/runner'

const [baseUrl = '', outputDir = ''] = process.argv.slice(2)
let reads = 0
const password = async (): Promise<string> => {
  reads += 1
  const value = process.env['VAULT_PASSWORD']
  if (value === undefined) throw new Error('the vault has no password')
  return value
}

const loaded = validateConfig(defineConfig({ apps: { web: chrome({ baseUrl }) }, secrets: { password } }), fileURLToPath(new URL('in-memory.config.ts', import.meta.url)))
if (!loaded.ok) throw new Error(loaded.failure.message)

const events: RetestEvent[] = []
const reporter: Reporter = {
  name: 'collector',
  onEvent: (event) => {
    events.push(event)
  },
  onRunEnd: () => undefined,
}
const options: RunOptions = {
  files: ['tests/sign-in.retest.ts'],
  rootDir: process.cwd(),
  apps: { kind: 'config', config: loaded.config, secrets: new Map([['password', { read: password }]]) },
  timeouts: ${JSON.stringify(defaultTimeouts)},
  outputDir,
  headless: true,
  signal: new AbortController().signal,
}
const result = await runFiles(options, [reporter])
const summary = {
  status: result.status,
  exitCode: result.exitCode,
  reads,
  events: events.length,
  invalidEvents: events.filter((event) => !parse(retestEventSchema, event).ok).length,
  validResult: parse(runResultSchema, result).ok,
  schemaFiles: [eventSchemaUrl, resultSchemaUrl].map((url) => existsSync(fileURLToPath(url))),
}
process.stderr.write(\`summary \${JSON.stringify(summary)}\\n\`)
`

const consumerMistakes = `import { secret, test } from '${packageName}'

test('uses an app the config does not have', { apps: ['desktop'] }, async () => {})

test('types a secret the config does not have', async ({ page }) => {
  await page.getByLabel('Password').fill(secret('pasword'))
})
`

const baseTsconfig = {
  compilerOptions: {
    target: 'es2024',
    lib: ['es2024'],
    module: 'nodenext',
    types: ['node'],
    strict: true,
    noEmit: true,
    erasableSyntaxOnly: true,
    verbatimModuleSyntax: true,
    allowImportingTsExtensions: true,
    noUncheckedIndexedAccess: true,
    exactOptionalPropertyTypes: true,
    skipLibCheck: false,
  },
}

const waveOneNames = `import type { KeyArgument, Keyboard, OptionChoice, ScrollDelta, SecretContext } from '${packageName}'
import type { HostCheckActual, HostCheckRecord, HostCheckResult, HostCheckStatus, NavigationCause, NavigationDocument, ObservedRecord, OptionChoiceRecord, PageFacts } from '${packageName}/protocol'
import type { HostCheck, PageNavigation, PageReading, ProxyOptions, ResolvedSecrets, RunFolder, StopReason, TextQuery } from '${packageName}/runner'
import { join } from 'node:path'
import { eventsFile, logsFolder, resultFile, testId, testTitle } from '${packageName}/protocol'
import { readRunFolder, resolveSecrets, RunFolderReadError, validateConfig } from '${packageName}/runner'
import { chrome, defineConfig } from '${packageName}'

const record: HostCheckRecord = { kind: 'address', origin: 'https://app.example', path: { pattern: '^/done', flags: '' } }
const status: HostCheckStatus = 'not_run'
const shown: HostCheckResult = { check: record, app: 'web', status }
const actual: HostCheckActual = { url: 'https://app.example/done', found: true }
const observed: ObservedRecord = { count: 0, visible: null, text: null, value: null, items: [], itemsTruncated: false }
const reading: PageReading = { url: undefined, navigating: false, found: [] }
const proxy: ProxyOptions = { server: 'http://127.0.0.1:8080', bypass: ['<-loopback>'] }
const query: TextQuery = { text: 'Saved', ignoreCase: false }
const enter: KeyArgument<'Enter'> = 'Enter'
const pressTab = (keyboard: Keyboard): Promise<void> => keyboard.press('Tab')
const id = testId('tests/checkout.retest.ts', testTitle('places an order', ['checkout']))
const checks: Record<string, HostCheck[]> = { [id]: [{ kind: 'text', text: 'Order placed', ignoreCase: true }, { kind: 'address', origin: 'https://app.example', path: /^\\/thanks/ }] }

const readCode = ({ signal }: SecretContext): string => (signal.aborted ? '' : '4417-2231')
const loaded = validateConfig(defineConfig({ apps: { web: chrome({ baseUrl: 'https://app.example', proxy }) }, secrets: { code: readCode } }), '/work/host.config.ts')
if (!loaded.ok) throw new Error(loaded.failure.message)
const secrets: ResolvedSecrets = resolveSecrets(loaded.config, {})
const read = secrets.ok ? secrets.secrets.get('code') : undefined

const choices: OptionChoice[] = ['Canada', { value: 'mx' }]
const delta: ScrollDelta = { y: 600 }
const recorded: OptionChoiceRecord[] = [{ label: 'Canada' }, { value: 'mx' }]
const cause: NavigationCause = 'action'
const facts: PageFacts = { url: 'https://app.example/done', title: 'Done' }
const opened: NavigationDocument = 'new'
const navigation: PageNavigation = { url: facts.url, title: Promise.resolve(facts.title), cause, document: opened, commandToken: 1 }
const reason: StopReason = { class: 'interrupted', message: 'The host is shutting down, so it stopped the run.' }
let missing = 'read'
try {
  const folder: RunFolder = readRunFolder(join(process.cwd(), 'no-run-here'))
  missing = folder.source
} catch (error) {
  missing = error instanceof RunFolderReadError ? error.message : 'another error'
}

process.stdout.write(\`\${JSON.stringify({
  id,
  checks: Object.keys(checks),
  secret: read === undefined ? 'none' : 'read' in read ? 'function' : 'value',
  folder: [eventsFile, resultFile, logsFolder],
  missing: missing.replace(process.cwd(), '<project>'),
  typed: [record, shown, actual, observed, reading, query, enter, typeof pressTab, choices, delta, recorded, navigation, reason].length,
})}\\n\`)
`

const waveOneConfig = `import { chrome, defineConfig } from '${packageName}'

const config = defineConfig({
  apps: { web: chrome({ baseUrl: process.env['TASK_APP_URL'] ?? 'http://127.0.0.1:4173' }) },
})

export default config

declare module '${packageName}' {
  interface Register {
    config: typeof config
  }
}
`

const waveOnePressTests = `import { expect, test } from '${packageName}'

test('submits a search with Enter, and moves the focus with Tab and back', async ({ page }) => {
  await page.goto('/actions')
  await page.getByLabel('Search').fill('release notes')
  await page.getByLabel('Search').press('Enter')
  await expect(page.getByTestId('submitted')).toHaveText('Searched for release notes')
  await page.goto('/actions')
  await page.getByLabel('First').press('Tab')
  await page.keyboard.press('Shift+Tab')
  await expect(page.getByTestId('focus')).toHaveText('first')
})
`

const waveOneChoicesTests = `import { expect, test } from '${packageName}'

test('chooses, ticks and scrolls', async ({ page }) => {
  await page.goto('/actions/choices')
  await page.getByLabel('Country').select('Canada')
  await page.getByLabel('Toppings').select(['Basil', { value: 'olives' }])
  await page.getByRole('checkbox', { name: 'Remember me' }).check()
  await page.getByLabel('Newsletter').check()
  await page.getByLabel('I agree').check()
  await page.getByLabel('I agree').uncheck()
  await expect(page.getByTestId('country-shown')).toHaveText('ca')
  await expect(page.getByTestId('toppings-shown')).toHaveText('olives,basil')
  await page.goto('/actions/scroll')
  await page.getByTestId('terms').scroll({ y: 2000 })
  await expect(page.getByTestId('accept-state')).toHaveText('enabled')
  await page.scroll({ y: 5000 })
  await expect(page.getByTestId('items-count')).toHaveText('30')
})
`

const waveOneMistakes = `import { test } from '${packageName}'

test('presses keys Retest does not send', async ({ page }) => {
  await page.getByLabel('Search').press('Entr')
  await page.keyboard.press('Ctrl+a')
})

test('chooses a number, and scrolls by nothing', async ({ page }) => {
  await page.getByLabel('Country').select(1)
  await page.scroll()
})
`

const hostToken = 'host-token-3f81c2a9'
const hostFile = 'checkout.retest.ts'
const shuttingDown: Failure = { class: 'interrupted', message: 'The host is shutting down, so it stopped the run.' }

describe('packed package: init, registered consumers, and host-style runs', () => {
  let root = ''
  let packed: Packed | undefined
  let consumerPromise: Promise<string> | undefined
  let waveOnePromise: Promise<string> | undefined
  let hostPromise: Promise<string> | undefined

  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'retest-package-'))
    packed = await packRetest(root)
  })

  after(async () => {
    if (root !== '') await rm(root, { recursive: true, force: true })
  })

  async function project(name: string, files: Record<string, string>): Promise<string> {
    assert.ok(packed !== undefined, 'the package was packed')
    const folder = join(root, name)
    await mkdir(folder)
    await writeFiles(folder, { 'package.json': json({ name: `retest-${name}`, private: true, type: 'module' }), ...files })
    await installPacked(folder, packed)
    await linkNodeTypes(folder)
    assert.ok(!folder.startsWith(repositoryRoot), 'the project lives outside the repository')
    return folder
  }

  function ensureConsumer(): Promise<string> {
    consumerPromise ??= project('consumer', {
      'retest.config.ts': consumerConfig,
      'tests/sign-in.retest.ts': signInTests,
      'tests/roles.retest.ts': roleTests,
      'run-programmatically.ts': programmaticRun,
      'tsconfig.json': json({ ...baseTsconfig, include: ['retest.config.ts', 'tests', 'run-programmatically.ts'] }),
      'mistakes/mistakes.ts': consumerMistakes,
      'mistakes/tsconfig.json': json({ extends: '../tsconfig.json', include: ['../retest.config.ts', 'mistakes.ts'] }),
    })
    return consumerPromise
  }

  function ensureWaveOneConsumer(): Promise<string> {
    waveOnePromise ??= project('wave-one', {
      'retest.config.ts': waveOneConfig,
      'tests/press.retest.ts': waveOnePressTests,
      'tests/choices.retest.ts': waveOneChoicesTests,
      'names.ts': waveOneNames,
      'tsconfig.json': json({ ...baseTsconfig, include: ['retest.config.ts', 'tests', 'names.ts'] }),
      'mistakes/mistakes.ts': waveOneMistakes,
      'mistakes/tsconfig.json': json({ extends: '../tsconfig.json', include: ['../retest.config.ts', 'mistakes.ts'] }),
    })
    return waveOnePromise
  }

  function ensureHostProject(): Promise<string> {
    hostPromise ??= (async () => {
      assert.ok(packed !== undefined, 'the package was packed')
      const folder = join(root, 'host-example')
      await mkdir(folder)
      await writeFiles(folder, { 'package.json': json({ name: 'host-example', private: true, type: 'module' }) })
      await installPacked(folder, packed)
      for (const name of ['host.ts', hostFile]) await copyFile(join(repositoryRoot, 'examples/host', name), join(folder, name))
      assert.ok(!folder.startsWith(repositoryRoot))
      return folder
    })()
    return hostPromise
  }

  test('the package exports its runner and protocol subpaths, each with its source, types and build', async () => {
    const consumer = await ensureConsumer()
    const manifest: unknown = JSON.parse(await readFile(join(consumer, 'node_modules', packageName, 'package.json'), 'utf8'))
    assert.ok(typeof manifest === 'object' && manifest !== null && 'exports' in manifest)
    const { exports } = manifest
    assert.ok(typeof exports === 'object' && exports !== null)
    assert.deepEqual(Object.keys(exports), ['.', './runner', './protocol', './playwright', './agent', './evaluation/ai-sdk', './package.json'])
    for (const subpath of ['.', './runner', './protocol', './playwright', './agent', './evaluation/ai-sdk']) {
      const entries: unknown = Reflect.get(exports, subpath)
      assert.ok(typeof entries === 'object' && entries !== null, subpath)
      assert.deepEqual(Object.keys(entries), ['retest-source', 'types', 'default'], subpath)
      const module = subpath === '.' ? 'index' : subpath === './evaluation/ai-sdk' ? 'evaluation/ai-sdk' : `${subpath.slice(2)}/index`
      assert.deepEqual(entries, { 'retest-source': `./src/${module}.ts`, types: `./dist/${module}.d.ts`, default: `./dist/${module}.js` }, subpath)
      for (const extension of ['.js', '.d.ts']) assert.ok(existsSync(join(consumer, 'node_modules', packageName, 'dist', module + extension)), `${subpath} ships ${extension}`)
    }
  })

  test('no file the build writes in dist is larger than 1 MB', () => {
    assert.ok(packed !== undefined, 'the package was built')
    const dist = join(repositoryRoot, 'dist')
    const files = readdirSync(dist, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile())
    const large = files.map((entry) => join(entry.parentPath, entry.name)).filter((path) => statSync(path).size > 1024 * 1024)
    assert.deepEqual(large.map((path) => `${relativePosixPath(dist, path)} ${statSync(path).size} bytes`), [])
  })

  test('init --yes --no-install in an empty folder writes the config, an example, a tsconfig, package.json and .gitignore', async () => {
    const tools = await ensureConsumer()
    const empty = join(root, 'empty')
    await mkdir(empty)
    const [retest, ...before] = installedRetest(tools)
    const init = await runProgram(retest, [...before, 'init', '--yes', '--no-install', '--no-mcp'], empty, { ...environmentOutsideJob(), NO_COLOR: '1' })
    assertSucceeded(init, 'retest init --yes --no-install')
    assert.deepEqual(
      Object.keys(snapshot(empty)),
      [...skillDestinations.flatMap((folder) => readSkill().map((file) => `${folder}/${file.path}`)), '.gitignore', 'package.json', 'retest.config.ts', 'tests/example.retest.ts', 'tests/tsconfig.json'].sort(),
    )
    const written: unknown = JSON.parse(readFileSync(join(empty, 'package.json'), 'utf8'))
    assert.deepEqual(written, {
      private: true,
      type: 'module',
      scripts: { 'test:e2e': 'retest run', 'typecheck:e2e': 'tsc -p tests/tsconfig.json' },
      devDependencies: { retest: 'latest', '@types/node': '^24.12.0', typescript: '^7.0.2' },
    })
    assert.deepEqual(JSON.parse(readFileSync(join(empty, 'tests/tsconfig.json'), 'utf8')), {
      compilerOptions: {
        target: 'es2024',
        module: 'esnext',
        moduleResolution: 'bundler',
        types: ['node'],
        strict: true,
        noEmit: true,
        allowImportingTsExtensions: true,
        verbatimModuleSyntax: true,
        erasableSyntaxOnly: false,
        noUncheckedIndexedAccess: true,
        skipLibCheck: true,
      },
      include: ['../retest.config.ts', '**/*'],
    })
    assert.equal(readFileSync(join(empty, '.gitignore'), 'utf8'), '.retest/\n')
    assert.match(readFileSync(join(empty, 'retest.config.ts'), 'utf8'), /declare module 'retest' \{\n {2}interface Register \{\n {4}config: typeof config/)
    assert.match(init.stdout, /\n {4}npm install +install the packages in package\.json\n/)
  })

  test('init --yes --ci github writes a project that type-checks on TypeScript 6 and 7 and runs its example, and a second init changes nothing', async (t) => {
    const app = await openApp(t)
    const initialized = await project('initialized', {})
    const [bin, ...before] = installedRetest(initialized)
    const first = await runProgram(bin, [...before, 'init', '--yes', '--no-install', '--no-mcp', '--ci', 'github'], initialized, { ...environmentOutsideJob(), NO_COLOR: '1' })
    assertSucceeded(first, 'retest init --yes --no-install --ci github')
    for (const path of ['retest.config.ts', 'tests/example.retest.ts', 'tests/tsconfig.json', '.github/workflows/retest.yml', '.gitignore']) {
      assert.match(first.stdout, new RegExp(`created +${path.replaceAll('.', '\\.')}`))
    }
    assert.match(first.stdout, /updated +package\.json +scripts: "test:e2e", "typecheck:e2e"/)
    assert.match(first.stdout, /updated +package\.json +devDependencies: typescript@\^7\.0\.2, @types\/node@\^24\.12\.0\n/)
    const workflow = readFileSync(join(initialized, '.github/workflows/retest.yml'), 'utf8')
    assert.match(workflow, /run: npm run typecheck:e2e\n.*run: npm run test:e2e/s)
    const config = readFileSync(join(initialized, 'retest.config.ts'), 'utf8')
    assert.match(config, /web: chrome\(\{\n {6}baseUrl: 'http:\/\/localhost:3000',/)

    const written = snapshot(initialized)
    const second = await runProgram(bin, [...before, 'init', '--yes', '--no-mcp', '--ci', 'github'], initialized, { ...environmentOutsideJob(), NO_COLOR: '1' })
    assertSucceeded(second, 'a second retest init')
    assert.deepEqual(snapshot(initialized), written)
    assert.doesNotMatch(second.stdout, /created|updated/)
    assert.equal(second.stdout.match(/left as is/g)?.length, 6 + skillDestinations.length, second.stdout)

    for (const [name, compiler] of Object.entries(compilers)) {
      assertSucceeded(await typecheck(compiler, initialized, 'tests/tsconfig.json'), `${name} on the project init wrote`)
    }
    const run = await runRetest(t, { files: [], cwd: initialized, browser: false, command: [bin, ...before], baseUrl: app.url })
    assert.equal(run.exit.code, 0, run.stderr)
    assertStdoutIsEvents(run)
    assert.equal(testNamed(run, 'loads the home page').status, 'passed')

    await writeFiles(initialized, { 'tests/governed.retest.ts': `import { test } from '${packageName}'\nimport { gone } from './gone'\n\ntest('never loads', async () => {\n  gone()\n})\n` })
    const listed = await runProgram(bin, [...before, 'list', 'tests/governed.retest.ts'], initialized, { ...environmentOutsideJob(), NO_COLOR: '1' })
    assert.equal(listed.code, 2, listed.stdout)
    assert.ok(listed.stderr.includes(`Imports from that file follow ${join(realpathSync(initialized), 'tests/tsconfig.json')}.`), listed.stderr)
  })

  test('a consumer with a registered config type-checks on TypeScript 6 and 7, and each mistake gives its message', async () => {
    const consumer = await ensureConsumer()
    for (const [name, compiler] of Object.entries(compilers)) {
      assertSucceeded(await typecheck(compiler, consumer), `${name} on the consumer`)
      const failed = await typecheck(compiler, consumer, 'mistakes/tsconfig.json')
      assert.notEqual(failed.code, 0, `${name} accepted the mistakes`)
      const errors = failed.stdout.split('\n').filter((line) => line.includes('error TS'))
      assert.equal(errors.length, 2, `${name}:\n${failed.stdout}`)
      assert.match(errors[0] ?? '', /mistakes\.ts\(3,\d+\): error TS2322: Type '"desktop"' is not assignable to type '("web" \| "admin"|"admin" \| "web")'/)
      assert.match(errors[1] ?? '', /mistakes\.ts\(6,\d+\): error TS2345: Argument of type '"pasword"' is not assignable to parameter of type '"password"'/)
    }
  })

  test('the consumer runs from its installed command line and via runFiles from the runner subpath', async (t) => {
    const app = await openApp(t)
    const consumer = await ensureConsumer()
    const cli = await runRetest(t, {
      files: [],
      cwd: consumer,
      browser: false,
      command: installedRetest(consumer),
      env: { TASK_APP_URL: app.url, TASK_APP_PASSWORD },
    })
    assert.equal(cli.exit.code, 0, cli.stderr)
    assertStdoutIsEvents(cli)
    assert.deepEqual(
      resultOf(cli).files.flatMap((file) => file.tests.map((each) => [each.name, each.status])),
      [
        ['keeps each role apart', 'passed'],
        ['signed-in', 'passed'],
        ['starts signed in', 'passed'],
      ],
    )
    assert.deepEqual(filesHolding(cli.output, TASK_APP_PASSWORD), [])

    const output = join(root, 'programmatic-run')
    const retest = await RetestProcess.start(t, {
      command: [process.execPath],
      args: ['run-programmatically.ts', app.url, output],
      cwd: consumer,
      env: { VAULT_PASSWORD: TASK_APP_PASSWORD },
    })
    const run = await readFinishedRun({ retest, output })
    await assertReleased(retest, run.events, output)
    assert.equal(run.exit.code, 0, run.stderr)
    const summary: unknown = JSON.parse(/^summary (.+)$/m.exec(run.stderr)?.[1] ?? 'null')
    assert.deepEqual(summary, {
      status: 'passed',
      exitCode: 0,
      reads: 1,
      events: run.events.length,
      invalidEvents: 0,
      validResult: true,
      schemaFiles: [true, true],
    })
    assert.deepEqual(
      resultOf(run).files.flatMap((file) => file.tests.map((each) => [each.name, each.status])),
      [
        ['signed-in', 'passed'],
        ['starts signed in', 'passed'],
      ],
    )
    const fill = eventsOf(run.events, 'action.completed').find((event) => event.secret === 'password')
    assert.ok(fill !== undefined && fill.valueLength === undefined)
    assert.deepEqual(filesHolding(output, TASK_APP_PASSWORD), [])
  })

  test('wave-1 exports type-check on TypeScript 6 and 7, refuse invalid key/choice/scroll calls, and run from the installed CLI', async (t) => {
    const folder = await ensureWaveOneConsumer()
    for (const [name, compiler] of Object.entries(compilers)) {
      assertSucceeded(await typecheck(compiler, folder), `${name} on the wave-1 consumer`)
      const failed = await typecheck(compiler, folder, 'mistakes/tsconfig.json')
      assert.notEqual(failed.code, 0, `${name} accepted the mistakes`)
      const errors = failed.stdout.split('\n').filter((line) => line.includes('error TS'))
      assert.equal(errors.length, 4, `${name}:\n${failed.stdout}`)
      assert.match(errors[0] ?? '', /mistakes\.ts\(4,\d+\): error TS2345: .*RetestTypeError<"press\(\) takes a named key such as Enter or ArrowDown, one character, or modifiers and a key, such as Control\+A\.">/)
      assert.match(errors[1] ?? '', /mistakes\.ts\(5,\d+\): error TS2345: .*RetestTypeError<"press\(\) takes the modifiers Shift, Control, Alt, Meta or ControlOrMeta before a key\.">/)
      assert.match(errors[2] ?? '', /mistakes\.ts\(9,\d+\): error TS2345: Argument of type 'number' is not assignable to parameter of type '(OptionChoice \| readonly OptionChoice\[\]|readonly OptionChoice\[\] \| OptionChoice)'\./)
      assert.match(errors[3] ?? '', /mistakes\.ts\(10,\d+\): error TS2554: Expected 1-2 arguments, but got 0\./)
    }
    const ran = await runProgram(process.execPath, ['names.ts'], folder)
    assertSucceeded(ran, 'node names.ts')
    assert.deepEqual(JSON.parse(ran.stdout), {
      id: 'tests/checkout.retest.ts > checkout > places an order',
      checks: ['tests/checkout.retest.ts > checkout > places an order'],
      secret: 'function',
      folder: ['events.jsonl', 'result.json', 'logs'],
      missing: `No run folder at ${join('<project>', 'no-run-here')}.`,
      typed: 13,
    })

    const app = await openApp(t)
    const run = await runRetest(t, { files: [], cwd: folder, browser: false, command: installedRetest(folder), env: { TASK_APP_URL: app.url } })
    assert.equal(run.exit.code, 0, run.stderr)
    assertStdoutIsEvents(run)
    assert.equal(testNamed(run, 'submits a search with Enter, and moves the focus with Tab and back').status, 'passed')
    assert.equal(testNamed(run, 'chooses, ticks and scrolls').status, 'passed')
    const completed = eventsOf(run.events, 'action.completed')
    assert.deepEqual(completed.filter((event) => event.command === 'press').map((event) => event.key), ['Enter', 'Tab', 'Shift+Tab'])
    assert.deepEqual(
      completed.filter((event) => ['select', 'check', 'uncheck', 'scroll'].includes(event.command)).map((event) => [event.command, event.input ?? event.via ?? event.scroll?.y ?? null]),
      [
        ['select', null],
        ['select', null],
        ['check', null],
        ['check', 'label'],
        ['check', null],
        ['uncheck', null],
        ['scroll', 2000],
        ['scroll', 5000],
      ],
    )
    assert.equal(app.searches(), 1)
    assert.equal(app.loads(), 1)
  })

  // --- Host-style runner (examples/host/host.ts) ---

  type Hosted = { app: TaskApp; proxy: FixtureProxy; project: string; started: StartedRun }

  async function startHostRun(t: TestContext, name: string, app: Omit<TaskAppOptions, 'requireHeader' | 'outbox'> = {}): Promise<Hosted> {
    const project = await ensureHostProject()
    const outbox = join(project, `outbox-${name}.txt`)
    const opened = await openApp(t, { ...app, requireHeader: PROXY_HEADER, outbox })
    const proxy = await startProxy()
    t.after(() => proxy.close())
    const started = await startHost(t, {
      cwd: project,
      command: [process.execPath, 'host.ts', opened.url, proxy.url, outbox],
      env: { HOST_PASSWORD: TASK_APP_PASSWORD, HOST_TOKEN: hostToken },
    })
    return { app: opened, proxy, project, started }
  }

  function rootOfHost(run: HostRun): string {
    const written = /^root (.+)$/m.exec(run.stderr)?.[1]
    assert.ok(written !== undefined, `the host named the folder it wrote the test into. stderr:\n${run.stderr}`)
    return written
  }

  function assertFolderReadBack(run: HostRun): void {
    const read = /^run folder read from (.+): (.+), (.+) (\d+) events$/m.exec(run.stderr)
    assert.deepEqual(read?.slice(1), ['result.json', 'the same result', 'the same', String(run.events.length)], run.stderr)
  }

  function assertOwnFolder(run: HostRun, project: string): string {
    const written = rootOfHost(run)
    assert.ok(!written.startsWith(project) && !written.startsWith(repositoryRoot))
    assert.deepEqual(readdirSync(written).sort(), [hostFile])
    assert.equal(existsSync(join(project, '.retest')), false)
    assert.equal(onlyEvent(run.events, 'run.started').rootDir, written)
    return written
  }

  test('host-style run passes: proxy carries every request, host checks are the parent’s, and no secret leaks', async (t) => {
    const { app, proxy, project, started } = await startHostRun(t, 'passing')
    const run = await finishHost(started)

    assert.equal(run.exit.code, 0, run.stderr)
    assert.equal(run.returned.status, 'passed')
    const written = assertOwnFolder(run, project)
    const runStarted = onlyEvent(run.events, 'run.started')
    assert.equal(runStarted.options.config, 'host.config.ts')
    assert.equal(existsSync(join(written, 'host.config.ts')), false)
    assert.deepEqual(Object.keys(runStarted.options.hostChecks ?? {}), [hostFile])
    assert.deepEqual(runStarted.files, [hostFile])
    assertFolderReadBack(run)

    const browsers = eventsOf(run.events, 'browser.started')
    assert.deepEqual(browsers.map((event) => event.target?.proxy), [{ server: proxy.url, bypass: ['<-loopback>'] }])
    assert.match(browsers[0]?.executablePath ?? '', /chromium_headless_shell-\d+/)
    assert.equal(app.refused(), 0)
    const carried = proxy.requests().map(({ method, target }) => `${method} ${target}`)
    for (const request of [`GET ${app.url}/code/sign-in`, `POST ${app.url}/code/send`, `POST ${app.url}/code/verify`, `GET ${app.url}/`, `POST ${app.url}/api/tasks`]) {
      assert.ok(carried.includes(request), `the proxy carried ${request}`)
    }

    const checks = eventsOf(run.events, 'host_check.passed')
    assert.deepEqual(checks.map((event) => [event.origin, event.check.kind, event.actual.title]), [
      ['parent', 'address', 'Tasks'],
      ['parent', 'text', 'Tasks'],
      ['parent', 'text', 'Tasks'],
    ])
    const [result] = run.returned.files.flatMap((each) => each.tests)
    assert.deepEqual(result?.hostChecks?.map((entry) => entry.status), ['passed', 'passed', 'passed'])

    const navigations = eventsOf(run.events, 'navigation').map((event) => [event.url.slice(app.url.length), event.cause, event.title, event.document, event.location?.line])
    assert.deepEqual(navigations, [
      ['/code/sign-in', 'goto', 'Sign in with a code', 'new', 8],
      ['/code/verify', 'action', 'Enter the code', 'new', 11],
      ['/account', 'action', 'Account', 'new', 15],
      ['/', 'action', 'Tasks', 'new', 18],
    ])
    const firstCheck = run.events.findIndex((event) => event.type === 'host_check.passed')
    const lastBefore = eventsOf(run.events.slice(0, firstCheck), 'navigation').at(-1)
    assert.deepEqual([lastBefore?.url, lastBefore?.cause], [`${app.url}/`, 'action'])

    assert.deepEqual(eventsOf(run.events, 'assertion.passed').map((event) => [event.matcher, event.judgedBy]), [
      ['toBeVisible', 'parent'],
      ['toHaveText', 'parent'],
      ['toHaveText', 'parent'],
    ])
    const actions = eventsOf(run.events, 'action.completed')
    assert.deepEqual(actions.filter((event) => event.secret !== undefined || event.command === 'press').map((event) => [event.command, event.secret ?? event.key]), [
      ['fill', 'password'],
      ['fill', 'code'],
      ['press', 'Enter'],
    ])

    const log = childLog(run, hostFile)
    for (const line of ['CANARY is set', 'HOST_TOKEN is not set', 'HOST_PASSWORD is not set']) assert.ok(log.includes(line), log)

    const [code, ...resent] = app.sentCodes()
    assert.ok(code !== undefined && resent.length === 0)
    for (const value of [TASK_APP_PASSWORD, code, hostToken]) {
      assert.deepEqual(filesHolding(run.output, value), [])
      assert.ok(!textHolds(run.stdout, value) && !textHolds(run.stderr, value))
    }
  })

  test('host-style run fails with host_check_failed on wrong page, and records shutting-down Failure on SIGTERM', async (t) => {
    const wrong = await startHostRun(t, 'wrong-page', { mode: 'wrong-page' })
    const wrongRun = await finishHost(wrong.started)
    assert.equal(wrongRun.exit.code, 1, wrongRun.stderr)
    assertOwnFolder(wrongRun, wrong.project)
    assertFolderReadBack(wrongRun)
    const [wrongResult] = wrongRun.returned.files.flatMap((each) => each.tests)
    assert.deepEqual([wrongResult?.status, wrongResult?.failure?.class], ['failed', 'host_check_failed'])
    assert.deepEqual(wrongResult?.hostChecks?.map((entry) => [entry.check.kind, entry.status]), [
      ['address', 'failed'],
      ['text', 'passed'],
      ['text', 'passed'],
    ])
    assert.match(wrongResult?.failure?.message ?? '', /the page is on http:\/\/127\.0\.0\.1:\d+\/drafts, expected http:\/\/127\.0\.0\.1:\d+\/\./)
    assert.equal(eventsOf(wrongRun.events, 'assertion.passed').length, 3)
    const lastNav = eventsOf(wrongRun.events, 'navigation').at(-1)
    assert.deepEqual([lastNav?.url, lastNav?.cause], [`${wrong.app.url}/drafts`, 'action'])

    const delayed = await startHostRun(t, 'stopped', { mode: 'delayed', delayMs: 60_000 })
    await delayed.started.retest.waitForEvent('action.completed', (event) => event.command === 'click' && event.locator?.by === 'role' && event.locator.name === 'Save')
    delayed.started.retest.signal('SIGTERM')
    const stoppedRun = await finishHost(delayed.started)
    assert.equal(stoppedRun.exit.code, 130, stoppedRun.stderr)
    assert.deepEqual([stoppedRun.returned.status, stoppedRun.returned.failure], ['interrupted', shuttingDown])
    const finished = onlyEvent(stoppedRun.events, 'run.finished')
    assert.deepEqual([finished.status, finished.exitCode, finished.failure], ['interrupted', 130, shuttingDown])
    const [stoppedResult] = stoppedRun.returned.files.flatMap((each) => each.tests)
    assert.deepEqual([stoppedResult?.status, stoppedResult?.failure], ['error', shuttingDown])
    assert.deepEqual(stoppedResult?.hostChecks?.map((entry) => entry.status), ['not_run', 'not_run', 'not_run'])
    assertOwnFolder(stoppedRun, delayed.project)
    assertFolderReadBack(stoppedRun)

    const report = await runCli(t, ['inspect', stoppedRun.output], { env: { NO_COLOR: '1' } })
    assert.equal(report.exit.code, 0, report.stderr)
    assert.ok(report.stdout.includes(shuttingDown.message), report.stdout)
  })
})

// --- examples/tasks typecheck and run ---

const tasksExample = join(repositoryRoot, 'examples/tasks')

function tasksExampleFiles(): Record<string, string> {
  const paths = ['retest.config.ts', ...readdirSync(join(tasksExample, 'tests')).map((name) => `tests/${name}`)]
  return Object.fromEntries(paths.map((path) => [path, readFileSync(join(tasksExample, path), 'utf8')]))
}

for (const [name, compiler] of Object.entries(compilers)) {
  test(`examples/tasks type-checks with ${name}`, async () => {
    assertSucceeded(await typecheck(compiler, tasksExample), `${name} on examples/tasks`)
  })
}

test('examples/tasks passes against the task app on two browsers and two emulated phones', async (t) => {
  const app = await openApp(t)
  const root = await writeProject(t, tasksExampleFiles())
  const run = await runProject(t, root, { timeouts: false, env: { TASK_APP_URL: app.url, TASK_APP_PASSWORD } })

  const options = onlyEvent(run.events, 'run.started').options
  assert.deepEqual(options.commandLineTimeouts, {})
  assert.deepEqual([options.timeouts.action, options.timeouts.assertion, options.timeouts.test], [5000, 5000, 30_000])

  const result = run.result
  assert.equal(run.exit.code, 1, JSON.stringify({
    stderr: run.stderr,
    failure: result?.failure,
    files: result?.files.filter((file) => file.collection === 'failed').map(({ file, failure }) => ({ file, failure })),
    tests: result?.files.flatMap((file) => file.tests).filter((test) => test.status !== 'passed' || (test.cleanupFailures?.length ?? 0) > 0).map(({ name, variantKey, status, failure, cleanupFailures }) => ({ name, variantKey, status, failure, cleanupFailures })),
  }, null, 2))
  const tests = resultOf(run).files.flatMap((file) => file.tests)
  assert.deepEqual(
    tests.map((each) => [each.name, each.variantKey, each.status]),
    [
      ['saves a task in each desktop browser', 'desktop=chrome', 'passed'],
      ['saves a task in each desktop browser', 'desktop=chromium', 'passed'],
      ['taps a button on each phone', 'phone=pixel', 'passed'],
      ['taps a button on each phone', 'phone=iphone', 'passed'],
      ['the desktop clicks and the phone taps', 'desktop=chrome,phone=pixel', 'passed'],
      ['the desktop clicks and the phone taps', 'desktop=chromium,phone=iphone', 'passed'],
      ['each role has a session of its own', 'admin=chrome,web=chrome', 'passed'],
      ['a task one role saves stays in its own browser', 'admin=chrome,web=chrome', 'passed'],
      ['signed-in', 'web=chrome', 'passed'],
      ['starts signed in from the saved state', 'web=chrome', 'passed'],
      ['starts signed out without it', 'web=chrome', 'passed'],
      ['saves "Release checklist"', 'web=chrome', 'passed'],
      ['saves "Groceries"', 'web=chrome', 'passed'],
      ['the server counts one save for one click', 'web=chrome', 'passed'],
      ['lists the buttons whose names contain "save"', 'web=chrome', 'failed'],
      ['compares values', 'web=chrome', 'passed'],
    ],
  )
  const ambiguous = tests.find((each) => each.name === 'lists the buttons whose names contain "save"')
  assert.equal(ambiguous?.failure?.message, 'getByRole(\'button\', { name: \'Delete\' }) matched 2 elements, and toHaveText needs exactly one. Their texts are "shown" and "inert".')
  assert.deepEqual(filesHolding(run.output, TASK_APP_PASSWORD), [])
})
