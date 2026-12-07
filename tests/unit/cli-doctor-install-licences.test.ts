import type { Server } from 'node:http'
import type { TestContext } from 'node:test'
import type { BuildInspection, BuildPin, PinnedLicences } from '../../src/cli/install/builds.ts'
import type { LoadedConfig } from '../../src/config/loaded.ts'
import type { PlaywrightLaunch } from '../../src/driver/choice.ts'
import type { AppServerOptions } from '../../src/runner/app-server.ts'
import type { FakeOptions } from './cli-fixtures.ts'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { dirname, join, sep } from 'node:path'
import { after, afterEach, before, beforeEach, describe, test } from 'node:test'
import { listLicencePins, readCheckedNotice, readLicenceNotices } from '../../src/cli/commands/licences.ts'
import { describeBrowserInstall, installerOf } from '../../src/cli/install/browser-install.ts'
import { buildFolder, buildPlatform, cacheFolders, cacheVariable, findPin, pinnedBuilds } from '../../src/cli/install/builds.ts'
import { renderMediaListing } from '../../src/cli/install/media-report.ts'
import { describeResult, installLicenceText, renderInspections } from '../../src/cli/install/report.ts'
import { app, chrome, chromium, env } from '../../src/config/define.ts'
import { LaunchError } from '../../src/driver/contract.ts'
import { installAdvice } from '../../src/driver/playwright/runtime.ts'
import { createStyle } from '../../src/reporters/style.ts'
import { AppServerError } from '../../src/runner/app-server.ts'
import { sha256Hex } from '../../src/shared/sha256.ts'
import { tempFolder } from '../support/temp-folder.ts'
import { unpinnedBuilds } from '../support/unpinned-host.ts'
import {
  escapePattern,
  homeEnvironment,
  installStandIn,
  listeningPort,
  standInLicence,
  standInPin,
  temporaryCache,
  writeEntries,
} from './builds-fixtures.ts'
import { fakeBrowser, fakeCli, loadedConfig } from './cli-fixtures.ts'
import { temporaryFolder } from './reporters-fixtures.ts'

describe('doctor', () => {
  const chromePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  const ready = 'http://localhost:3000'
  const project = temporaryFolder()
  writeFileSync(`${project}/retest.config.ts`, '')

  const doctorLogs = join(project, '.retest', 'doctor')

  // A browser writes its log as it starts, which makes the folder the log is in.
  function writeLog(logFile: string, text = 'browser output\n'): void {
    mkdirSync(dirname(logFile), { recursive: true })
    writeFileSync(logFile, text)
  }

  type Calls = { launches: PlaywrightLaunch[]; starts: AppServerOptions[]; stops: number; probes: string[] }

  function recorded(options: Partial<FakeOptions> & { config: LoadedConfig }) {
    const calls: Calls = { launches: [], starts: [], stops: 0, probes: [] }
    const fake = fakeCli({
      cwd: project,
      launchBrowser: async (launch) => {
        calls.launches.push(launch)
        writeLog(launch.logFile)
        // Playwright finds the program of Chrome's channel itself, and the browser reports where it was.
        return fakeBrowser(launch.executablePath ?? (launch.channel === 'chrome' ? chromePath : undefined))
      },
      startAppServer: async (start) => {
        calls.starts.push(start)
        return { status: 'started', pid: 5151, durationMs: 2100, stop: async () => void calls.stops++ }
      },
      probeReady: async (url) => {
        calls.probes.push(url)
        return true
      },
      ...options,
    })
    return { fake, calls }
  }

  async function doctor(options: Partial<FakeOptions> & { config: LoadedConfig }, args: string[] = []) {
    const { fake, calls } = recorded(options)
    const code = await fake.cli(['doctor', ...args])
    return { code, stdout: fake.stdout.text, stderr: fake.stderr.text, calls }
  }

  const oneApp = loadedConfig(project, { apps: { web: chrome({ baseUrl: ready, start: { command: 'npm run dev', ready } }) } })

  beforeEach(() => rmSync(doctorLogs, { recursive: true, force: true }))

  test('all ready: launches the browser once and closes it, starts the server and stops it', async () => {
    const { code, stdout, stderr, calls } = await doctor({ config: oneApp })
    assert.equal(code, 0, stderr)
    assert.equal(
      stdout,
      [
        '',
        `  web   chrome()                 ✓ Chrome 154.0.7195.41   ${chromePath}`,
        '        npm run dev              ✓ started, http://localhost:3000 answered after 2.1s, then stopped',
        '',
        '  Ready. 1 app, 1 target.',
        '',
      ].join('\n'),
    )
    assert.equal(calls.launches.length, 1)
    assert.deepEqual({ ...calls.launches[0], logFile: '' }, { engine: 'chromium', channel: 'chrome', headless: true, logFile: '' })
    assert.equal(calls.stops, 1)
    assert.deepEqual(calls.starts.map((start) => [start.name, start.start.command]), [['web', 'npm run dev']])
    const logFile = calls.launches[0]?.logFile ?? ''
    assert.ok(logFile.startsWith(`${doctorLogs}${sep}`), `the logs are in the project's .retest/doctor, not the temporary folder: ${logFile}`)
    assert.equal(existsSync(doctorLogs), false, 'the logs of a clean check are removed, with the folder they were in')
  })

  test('a server that already answers is used and left running', async () => {
    const startAppServer: FakeOptions['startAppServer'] = async () => ({ status: 'reused', durationMs: 3, stop: async () => assert.fail('never stopped') })
    const { code, stdout } = await doctor({ config: oneApp, startAppServer })
    assert.equal(code, 0)
    assert.match(stdout, /\n {8}npm run dev {14}✓ already running, http:\/\/localhost:3000 answered\n/)
  })

  test("a browser that is not installed is reported in the driver's words, with the command that installs it", async () => {
    const missing = `Chromium did not start on the Playwright driver: Executable doesn't exist at /home/ada/.cache/ms-playwright/chromium-1200/chrome-linux64/chrome. ${installAdvice('Chromium', undefined)}`
    const launchBrowser: FakeOptions['launchBrowser'] = async (launch) => {
      writeLog(launch.logFile)
      throw new LaunchError(missing)
    }
    const config = loadedConfig(project, { apps: { web: chromium() } })
    const { code, stdout } = await doctor({ config, launchBrowser })
    assert.equal(code, 2)
    assert.ok(stdout.includes(`✗ ${missing}\n`), stdout)
    assert.match(stdout, /Install it with npx retest install chromium\.\n/)
  })

  test('a browser that does not start points to its log, which is kept', async () => {
    const launchBrowser: FakeOptions['launchBrowser'] = async (launch) => {
      writeLog(launch.logFile)
      throw new LaunchError('The browser exited with code 1 before it answered.')
    }
    const { code, stdout } = await doctor({ config: oneApp, launchBrowser })
    assert.equal(code, 2)
    const fix = /\n {35}The browser's log is at (\S+)\.\n/.exec(stdout)
    assert.ok(fix !== null, stdout)
    assert.match(stdout, /✗ The browser exited with code 1 before it answered\.\n/)
    const logFile = fix[1] ?? ''
    // The log's path is written as this system writes paths.
    const separator = escapePattern(sep)
    assert.match(logFile, new RegExp(`^${escapePattern(doctorLogs)}${separator}\\d{4}-\\d\\d-\\d\\dT\\d\\d-\\d\\d-\\d\\d\\.\\d{3}Z${separator}logs${separator}browser-`))
    assert.equal(existsSync(logFile), true, 'the logs a fix points to are kept')
  })

  test('a launch that wrote no log names none', async () => {
    const launchBrowser: FakeOptions['launchBrowser'] = async () => {
      throw new LaunchError('No browser at /opt/missing/chrome. Pass the path to a Chromium or Chrome executable.')
    }
    const { code, stdout } = await doctor({ config: oneApp, launchBrowser })
    assert.equal(code, 2)
    assert.match(stdout, /✗ No browser at \/opt\/missing\/chrome\. Pass the path to a Chromium or Chrome executable\.\n/)
    assert.doesNotMatch(stdout, /log is at/)
  })

  test('a problem whose fix names no log removes the logs all the same', async () => {
    const startAppServer: FakeOptions['startAppServer'] = async () => {
      throw new AppServerError({ class: 'setup_failed', message: 'The command npm run dev could not start.' })
    }
    const { code, calls } = await doctor({ config: oneApp, startAppServer })
    assert.equal(code, 2)
    assert.equal(calls.launches.length, 1, 'the browser wrote its log')
    assert.equal(existsSync(doctorLogs), false)
  })

  test('an app that never answers is reported with its fix', async () => {
    const startAppServer: FakeOptions['startAppServer'] = async (start) => {
      throw new AppServerError({ class: 'setup_failed', message: `The server for web did not answer at ${ready} within 60000 ms. Its output is in ${start.logFile}.` })
    }
    const { code, stdout } = await doctor({ config: oneApp, startAppServer })
    assert.equal(code, 2)
    assert.match(stdout, /\n {8}npm run dev {14}✗ The server for web did not answer at http:\/\/localhost:3000 within 60000 ms\. Its output is in \S+app-web-\w+\.log\.\n/)
    assert.match(stdout, /\n {35}Check start in the config: its command, and ready, the address that answers once the app is up\.\n/)
    assert.match(stdout, /\n {2}1 problem\. Fix it and run npx retest doctor again\.\n$/)
  })

  test('an app without start is asked at its base URL', async () => {
    const config = loadedConfig(project, { apps: { web: chromium({ baseUrl: 'https://staging.example.com' }) } })
    const answered = await doctor({ config })
    assert.match(answered.stdout, /\n {8}https:\/\/staging\.example\.com {3}✓ answered\n/)
    assert.deepEqual(answered.calls.probes, ['https://staging.example.com'])
    const silent = await doctor({ config, probeReady: async () => false })
    assert.equal(silent.code, 2)
    assert.match(silent.stdout, /✗ did not answer\n {40}Start the app, or add start to the config so Retest starts it\.\n/)
  })

  test('targets that share a browser launch it once, and each is listed with its call', async () => {
    const config = loadedConfig(project, {
      apps: {
        web: app({ targets: { chromium: chromium(), pixel: chromium({ emulate: 'Pixel 9' }), headed: chromium({ headless: false }) } }),
      },
    })
    const { code, stdout, calls } = await doctor({ config })
    assert.equal(code, 0)
    assert.equal(calls.launches.length, 2, 'once headless, once headed')
    assert.match(stdout, /\n {2}web {3}chromium\(\) {32}✓ Chrome/)
    assert.match(stdout, /\n {8}pixel: chromium\(\{ emulate: 'Pixel 9' \}\) {3}✓ Chrome/)
    assert.match(stdout, /\n {8}headed: chromium\(\{ headless: false \}\) {5}✓ Chrome/)
    assert.match(stdout, /\n {2}Ready\. 1 app, 3 targets\.\n$/)
  })

  test("names each target's proxy, which only a page's context uses, so the launch never checks it", async () => {
    const config = loadedConfig(project, {
      apps: {
        web: app({
          targets: {
            chrome: chrome({ proxy: { server: 'http://127.0.0.1:8080', bypass: ['<-loopback>', '*.internal'] } }),
            direct: chrome(),
          },
        }),
      },
    })
    const { code, stdout, calls } = await doctor({ config })
    assert.equal(code, 0)
    assert.equal(calls.launches.length, 1, 'the proxy is not a launch setting')
    assert.match(stdout, new RegExp(`\\n {2}web {3}chrome\\(\\) {17}✓ Chrome 154\\.0\\.7195\\.41 · proxy http://127\\.0\\.0\\.1:8080 · bypass <-loopback>, \\*\\.internal {3}${chromePath}\\n`))
    const direct = stdout.split('\n').find((line) => line.includes('direct: chrome()')) ?? ''
    assert.match(direct, /✓ Chrome 154\.0\.7195\.41 +\/Applications\//)
    assert.doesNotMatch(direct, /proxy/)
    const help = fakeCli({ cwd: project })
    await help.cli(['help', 'doctor'])
    assert.match(help.stdout.text, /A target with a proxy shows its address; the proxy itself is not checked\./)
  })

  test('checks each secret the environment supplies, and never calls a function source', async () => {
    const config = loadedConfig(project, {
      apps: { web: chromium() },
      secrets: { password: env('TEST_PASSWORD'), token: env('API_TOKEN'), code: () => assert.fail('never called') },
    })
    const { code, stdout } = await doctor({ config, env: { TEST_PASSWORD: 'hunter2' } })
    assert.equal(code, 2)
    assert.match(stdout, /\n {2}secrets {3}password {17}✓ TEST_PASSWORD is set\n/)
    assert.match(stdout, /\n {12}token {20}✗ The secret "token" reads API_TOKEN, which is not set\./)
    assert.doesNotMatch(stdout, /hunter2|code/)
  })

  // A server that prints its settings as it starts would otherwise write a secret into a log doctor keeps.
  test('gives each server it starts a redactor that already knows the environment secrets', async () => {
    const config = loadedConfig(project, {
      apps: { web: chrome({ baseUrl: ready, start: { command: 'npm run dev', ready } }) },
      secrets: { password: env('TEST_PASSWORD'), token: env('API_TOKEN'), code: () => assert.fail('never called') },
    })
    const { code, calls } = await doctor({ config, env: { TEST_PASSWORD: 'hunter2', API_TOKEN: 'abcd-1234' } })
    assert.equal(code, 0)
    const [start] = calls.starts
    assert.ok(start?.redactor !== undefined, 'the server writes its log through a redactor')
    assert.equal(start.redactor.redact('PASSWORD=hunter2 TOKEN=abcd-1234 CODE=code'), 'PASSWORD={{password}} TOKEN={{token}} CODE=code')
  })

  test('redacts a command, ready address, browser description and executable path before printing them', async () => {
    const password = 'doctor-password a+/&'
    const token = 'doctor-token-1234'
    const address = `${ready}/?token=${encodeURIComponent(password)}`
    const command = `PASSWORD=${password} node server.js`
    const executablePath = `/browser/${token}/chrome`
    const config = loadedConfig(project, {
      apps: { web: chrome({ baseUrl: address, start: { command, ready: address } }) },
      secrets: { password: env('TEST_PASSWORD'), token: env('API_TOKEN') },
    })
    const { code, stdout, calls } = await doctor({
      config,
      env: { TEST_PASSWORD: password, API_TOKEN: token },
      // Playwright finds the program of Chrome's channel itself, and the browser reports where it was.
      launchBrowser: async (launch) => {
        writeLog(launch.logFile)
        return fakeBrowser(launch.executablePath ?? executablePath, `Chrome ${token}`)
      },
    })
    assert.equal(code, 0)
    for (const value of [password, encodeURIComponent(password), token]) assert.equal(stdout.includes(value), false)
    assert.ok(stdout.includes('PASSWORD={{password}} node server.js'))
    assert.ok(stdout.includes('token={{password}}'))
    assert.ok(stdout.includes('/browser/{{token}}/chrome'))
    assert.deepEqual(calls.starts.map((start) => [start.start.command, start.start.ready]), [[command, address]], 'only display text is rewritten')
  })

  test('a failed browser launch receives a redactor before writing the log that doctor keeps', async () => {
    const password = 'doctor-password a+/&'
    const encoded = encodeURIComponent(password)
    const config = loadedConfig(project, {
      apps: { web: chromium() },
      secrets: { password: env('TEST_PASSWORD') },
    })
    let logFile = ''
    const { code, stdout } = await doctor({
      config,
      env: { TEST_PASSWORD: password },
      launchBrowser: async (launch) => {
        assert.ok(launch.redact !== undefined, 'the process receives a redactor before it starts')
        logFile = launch.logFile
        writeLog(logFile, launch.redact(`PASSWORD=${password} URL=${encoded}\n`))
        throw new LaunchError(`The browser printed ${password} and did not start.`)
      },
    })
    assert.equal(code, 2)
    assert.ok(existsSync(logFile), 'a reported browser failure keeps its log')
    assert.equal(readFileSync(logFile, 'utf8'), 'PASSWORD={{password}} URL={{password}}\n')
    assert.equal(stdout.includes(password), false)
    assert.match(stdout, /The browser printed \{\{password\}\} and did not start\./)
  })

  test('prints base and ready addresses without URL credentials while checking the original address', async () => {
    const address = 'http://doctor-user:doctor-password@localhost:3000/ready'
    const baseOnly = loadedConfig(project, { apps: { web: chromium({ baseUrl: address }) } })
    const checked = await doctor({ config: baseOnly })
    assert.deepEqual(checked.calls.probes, [address])
    assert.match(checked.stdout, /http:\/\/localhost:3000\/ready/)
    assert.doesNotMatch(checked.stdout, /doctor-user|doctor-password/)
    const withStart = loadedConfig(project, { apps: { web: chromium({ start: { command: 'node server.js', ready: address } }) } })
    const started = await doctor({ config: withStart })
    assert.doesNotMatch(started.stdout, /doctor-user|doctor-password/)
    assert.equal(started.calls.starts[0]?.start.ready, address)
    const refused = await doctor({
      config: withStart,
      startAppServer: async () => { throw new AppServerError({ class: 'setup_failed', message: `No answer at ${address}.` }) },
    })
    assert.equal(refused.code, 2)
    assert.match(refused.stdout, /No answer at http:\/\/localhost:3000\/ready\./)
    assert.doesNotMatch(refused.stdout, /doctor-user|doctor-password/)
    const cleanup = await doctor({
      config: withStart,
      startAppServer: async () => ({
        status: 'started',
        pid: 5151,
        durationMs: 1,
        stop: async () => { throw new Error(`Could not stop ${address}.`) },
      }),
    })
    assert.equal(cleanup.code, 2)
    assert.doesNotMatch(cleanup.stdout, /doctor-user|doctor-password/)
  })

  test('an interrupt stops the checks, removes their logs and exits 130', async () => {
    const controller = new AbortController()
    const launchBrowser: FakeOptions['launchBrowser'] = async (launch) => {
      writeLog(launch.logFile)
      controller.abort('SIGINT')
      return fakeBrowser(launch.executablePath)
    }
    const { code, stdout, calls } = await doctor({ config: oneApp, launchBrowser, signal: controller.signal })
    assert.equal(code, 130)
    assert.equal(stdout, '')
    assert.deepEqual(calls.starts, [], 'no server is started once interrupted')
    assert.equal(existsSync(doctorLogs), false)
  })

  test('without a config it says how to get one, and rejects files', async () => {
    const empty = temporaryFolder()
    const fake = fakeCli({ cwd: empty })
    assert.equal(await fake.cli(['doctor']), 2)
    assert.equal(
      fake.stderr.text,
      'error: doctor checks the browsers and apps in a config. No retest.config.ts here. Run npx retest init to write one.\nSee retest help doctor.\n',
    )
    const withFiles = await doctor({ config: oneApp }, ['tests/a.retest.ts'])
    assert.equal(withFiles.code, 2)
    assert.match(withFiles.stderr, /doctor takes no files, received tests\/a\.retest\.ts\./)
  })
})

describe('retest install', () => {
  // `retest install` through the command line with a home folder of its own. Real downloads never happen here: the
  // global fetch fails the test unless a case points the mirror at the stand-in server on this machine.
  const cwd = tempFolder('retest-install-cwd-')
  let fetches = 0
  let allowFetch = false
  const realFetch = globalThis.fetch
  const requests: string[] = []
  let server: Server
  let mirror = ''

  before(async () => {
    server = createServer((request, response) => {
      requests.push(request.url ?? '')
      response.setHeader('content-length', '11')
      response.end('not a build')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    mirror = `http://127.0.0.1:${listeningPort(server)}`
  })

  after(async () => {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  beforeEach(() => {
    fetches = 0
    allowFetch = false
    globalThis.fetch = async (input, init) => {
      fetches += 1
      if (!allowFetch) throw new Error('this case must not touch the network')
      return realFetch(input, init)
    }
  })

  afterEach(() => {
    globalThis.fetch = realFetch
  })

  async function install(args: string[], envVars: Record<string, string> = homeEnvironment(tempFolder('retest-install-home-')), signal?: AbortSignal) {
    const fake = fakeCli({ cwd, env: envVars, ...(signal === undefined ? {} : { signal }) })
    const code = await fake.cli(['install', ...args])
    return { code, stdout: fake.stdout.text, stderr: fake.stderr.text }
  }

  // The pins differ by machine; the cases that read the macOS arm64 pins are skipped by name elsewhere.
  function onMac(t: TestContext): boolean {
    if (buildPlatform() === 'mac-arm64') return true
    t.skip(`unverified here: these cases read the macOS arm64 pins, and this machine is ${process.platform} ${process.arch}`)
    return false
  }

  test('documents its engines, the cache, and the mirror variable', async () => {
    const fake = fakeCli({ cwd })
    assert.equal(await fake.cli(['help', 'install']), 0)
    const help = fake.stdout.text
    assert.match(help, /^Usage\n {2}retest install \[engine\.\.\.\] \| --list \[options\]\n/)
    assert.match(help, /Installs each browser named, chromium, firefox, webkit, chrome or msedge, with the installer of Playwright 1\.65\.1,\nthe release Retest drives, where that installer puts it\. With no engine named, installs chromium\./)
    assert.match(help, /Engines: chromium, firefox, webkit, chrome, msedge, electron, webdriveragent, mac2, media, supervisor\./)
    assert.match(help, /--with-deps +With a browser, install the system libraries it needs too/)
    assert.match(help, /RETEST_DOWNLOAD_MIRROR names a mirror/)
    assert.match(help, /run, doctor and --list never download/)
    const general = fakeCli({ cwd })
    await general.cli(['--help'])
    assert.match(general.stdout.text, /\n {2}install \[engine\.\.\.\] +Install the browsers and pinned builds a run needs, or list what this machine holds\n/)
  })

  test('names the engines it knows, and keeps --with-deps to a browser and --verify and --json to --list', { skip: unpinnedBuilds }, async () => {
    const typo = await install(['firefx'])
    assert.equal(typo.code, 2)
    assert.match(typo.stderr, /Unknown engine firefx\. Did you mean firefox\?/)
    const unknown = await install(['safari'])
    assert.match(unknown.stderr, /Unknown engine safari\. The engines are chromium, firefox, webkit, chrome, msedge, electron, webdriveragent, mac2, media and supervisor\./)
    assert.match((await install(['electron', '--json'])).stderr, /--verify and --json go with --list\./)
    assert.match((await install(['--list', 'electron'])).stderr, /--list takes no engines, received electron\./)
    assert.match((await install(['electron', '--with-deps'])).stderr, /--with-deps goes with a browser to install\./)
    assert.match((await install(['--list', '--with-deps'])).stderr, /--with-deps goes with a browser to install\./)
    assert.equal(fetches, 0)
  })

  test("says how a browser's install through Playwright's installer ended, in the columns of the others", () => {
    const style = createStyle(false)
    assert.equal(describeBrowserInstall('firefox', { ok: true }, style, 17), "  ✓ firefox          Playwright's Firefox, from Playwright 1.65.1's installer, installed\n")
    assert.equal(describeBrowserInstall('msedge', { ok: true }, style, 17), "  ✓ msedge           Microsoft Edge, from Playwright 1.65.1's installer, installed\n")
    assert.equal(describeBrowserInstall('chrome', { ok: false, message: "Playwright's installer exited with code 1: ERROR: Failed to install chrome", stopped: false }, style, 17), "  ✗ chrome           Playwright's installer exited with code 1: ERROR: Failed to install chrome\n")
  })

  // A machine with no pins is refused for that before its cache folder is looked for.
  test('refuses a HOME, or on Windows a LOCALAPPDATA, that is not an absolute folder, which leaves no cache folder', { skip: unpinnedBuilds }, async () => {
    const homeless = await install(['--list'], {})
    assert.equal(homeless.code, 2)
    assert.match(homeless.stderr, new RegExp(`${cacheVariable()} is not set to an absolute folder, so Retest has no cache folder to install into or read\\.`))
    assert.equal(fetches, 0)
  })

  test('lists every pin for this machine and what the cache holds, downloading nothing', async (t) => {
    if (!onMac(t)) return
    const home = tempFolder('retest-install-home-')
    const listed = await install(['--list'], { ...homeEnvironment(home), NO_COLOR: '1' })
    assert.equal(listed.code, 0, listed.stderr)
    const lines = listed.stdout.split('\n').map((line) => line.trim().replaceAll(/ {2,}/g, ' | '))
    assert.ok(lines.includes(`Pinned builds for macOS arm64, in ${join(home, 'Library/Caches/retest')}`), listed.stdout)
    assert.ok(lines.includes('electron | Electron 44.5.1 | - not installed · npx retest install electron'), listed.stdout)
    assert.ok(lines.includes('MIT and BSD, notices kept with the build'), listed.stdout)
    assert.doesNotMatch(listed.stdout, /Licence licenses\/|SHA-256|Source https:|Patches https:|chromium|firefox|webkit/)
    for (const line of [
      'webdriveragent | WebDriverAgent 16.13.6 | - not installed · npx retest install webdriveragent',
      'mac2 | WebDriverAgentMac (appium-mac2-driver) 4.3.6 | - not installed · npx retest install mac2',
    ]) assert.ok(lines.includes(line), `${line}:\n${listed.stdout}`)
    assert.ok(lines.includes('Nothing was downloaded.'))
    assert.equal(fetches, 0)
    assert.equal(existsSync(join(home, 'Library')), false, 'listing makes no folder')
  })

  test('lists as JSON, with each pin, its state and how it is installed or why not', async (t) => {
    if (!onMac(t)) return
    const listed = await install(['--list', '--json'])
    assert.equal(listed.code, 0)
    const document = JSON.parse(listed.stdout) as { schemaVersion: number; platform: string; builds: { engine: string; state: string; pinnedSha256: string | null; licences?: PinnedLicences; install: { command?: string; refused?: string; missingNotices?: string[] } }[] }
    assert.equal(document.schemaVersion, 1)
    assert.equal(document.platform, 'mac-arm64')
    assert.deepEqual(document.builds.map((build) => [build.engine, build.state]), [['electron', 'missing'], ['webdriveragent', 'missing'], ['mac2', 'missing'], ['media', 'missing']])
    const byEngine = new Map(document.builds.map((build) => [build.engine, build]))
    assert.deepEqual(byEngine.get('electron')?.install, { command: 'npx retest install electron' })
    assert.equal(byEngine.get('electron')?.pinnedSha256, '1d75703019bb16461ae65f3081d7e6f5c0b11e901d0ccb5c343bcf7bcdd6435c')
    const electron = findPin('electron', 'mac-arm64')
    assert.ok(electron?.kind === 'archive' && electron.licences.inspected)
    assert.deepEqual(byEngine.get('electron')?.licences, electron.licences)
    assert.equal(fetches, 0)
  })

  test('marks a build folder that holds no record as not matching, and exits 2', async (t) => {
    if (!onMac(t)) return
    const home = tempFolder('retest-install-home-')
    const folders = cacheFolders(homeEnvironment(home))
    const pin = findPin('electron', 'mac-arm64')
    assert.ok(folders !== undefined && pin !== undefined)
    await mkdir(buildFolder(folders, pin), { recursive: true })
    const listed = await install(['--list'], { ...homeEnvironment(home), NO_COLOR: '1' })
    assert.equal(listed.code, 2)
    assert.match(listed.stdout, /electron +Electron 44\.5\.1 +✗ not as recorded in .+electron-44\.5\.1-mac-arm64\n +.+ holds no build\.json, so nothing records what is in it\.\n +Remove the folder and run npx retest install electron again\./)
    assert.match(listed.stdout, /One build does not match its record\./)
    const refused = await install(['electron'], { ...homeEnvironment(home), NO_COLOR: '1' })
    assert.equal(refused.code, 2)
    assert.match(refused.stdout, /✗ electron +Electron 44\.5\.1 is in .+, but not as recorded: .+ Remove .+ and run the install again\./)
    assert.equal(fetches, 0)
  })

  test('downloads Electron from a mirror only when asked, and stops at a size that is not the pinned one', async (t) => {
    if (!onMac(t)) return
    allowFetch = true
    const home = tempFolder('retest-install-home-')
    const beforeCount = requests.length
    const result = await install(['electron'], { ...homeEnvironment(home), NO_COLOR: '1', RETEST_DOWNLOAD_MIRROR: mirror })
    assert.equal(result.code, 2)
    assert.deepEqual(requests.slice(beforeCount), ['/github.com/electron/electron/releases/download/v44.5.1/electron-v44.5.1-darwin-arm64.zip'])
    assert.ok(result.stdout.includes(`  Downloading Electron 44.5.1 for macOS arm64 from ${mirror}/github.com/electron/electron/releases/download/v44.5.1/electron-v44.5.1-darwin-arm64.zip (124.2 MiB)\n`), result.stdout)
    assert.ok(result.stdout.includes(`✗ electron         127.0.0.1:${new URL(mirror).port} offers 11 bytes, and the pinned archive is 130259261 bytes. Nothing was installed.`), result.stdout)
    const browsers = join(home, 'Library/Caches/retest/browsers')
    assert.deepEqual(readdirSync(join(browsers, 'downloads')), [], 'no partial archive is left')
    assert.deepEqual(readdirSync(browsers).sort(), ['downloads'])
  })

  test('rejects a hand-written cache record that disagrees with the archive pin, and exits 2', async (t) => {
    if (!onMac(t)) return
    const home = tempFolder('retest-install-home-')
    const folders = cacheFolders(homeEnvironment(home))
    const pin = findPin('electron', 'mac-arm64')
    assert.ok(folders !== undefined && pin?.kind === 'archive')
    const folder = buildFolder(folders, pin)
    // A hand-written record that claims everything, as the review's hand-filled cache did.
    await mkdir(join(folder, 'build'), { recursive: true })
    await writeFile(join(folder, 'build.json'), JSON.stringify({ schemaVersion: 1, engine: 'electron', version: pin.version, platform: 'mac-arm64', source: pin.archive.url, fetchedFrom: 'hand', archive: { size: 1, sha256: 'not-an-archive' }, executable: { path: pin.executable.path, sha256: pin.executable.sha256 }, files: [], licences: [], tree: { sha256: 'x' }, installedAt: '2026-10-05T00:00:00.000Z', installedBy: 'hand' }))
    for (const args of [['--list'], ['--list', '--verify']]) {
      const listed = await install(args, { ...homeEnvironment(home), NO_COLOR: '1' })
      assert.equal(listed.code, 2, args.join(' '))
      const lines = listed.stdout.split('\n').map((line) => line.trim().replaceAll(/ {2,}/g, ' | '))
      assert.ok(lines.includes(`electron | Electron 44.5.1 | ✗ not as recorded in ${folder}`), listed.stdout)
      assert.ok(lines.includes('Remove the folder and run npx retest install electron again.'), listed.stdout)
      assert.ok(lines.includes(`It was installed from an archive with SHA-256 not-an-archive, not the pinned ${pin.archive.sha256}.`), listed.stdout)
      assert.ok(lines.includes('One build does not match its record.'), listed.stdout)
      assert.ok(!/electron .*✓/.test(listed.stdout), 'it is never listed as installed')
    }
    const document = JSON.parse((await install(['--list', '--json'], homeEnvironment(home))).stdout) as { builds: { engine: string; state: string; executablePath?: string }[] }
    const electron = document.builds.find((build) => build.engine === 'electron')
    assert.deepEqual([electron?.state, electron?.executablePath], ['damaged', undefined])
    assert.equal(fetches, 0)
  })

  test('refuses a mirror with a query or a fragment by name, before anything is fetched, and never prints it back', { skip: unpinnedBuilds }, async () => {
    for (const [given, named] of [['https://mirror.example.com/?token=mirror-secret', 'a query'], ['https://mirror.example.com/builds#mirror-secret', 'a fragment'], ['https://mirror.example.com/?', 'a query']] as const) {
      const result = await install(['electron'], { ...homeEnvironment(tempFolder('retest-install-home-')), RETEST_DOWNLOAD_MIRROR: given })
      assert.equal(result.code, 2, given)
      assert.match(result.stderr, new RegExp(`^error: RETEST_DOWNLOAD_MIRROR carries ${named}, which Retest neither sends to a mirror nor records\\. Give the mirror's address without it\\.`), given)
      assert.ok(!result.stderr.includes('mirror-secret') && !result.stdout.includes('mirror-secret'), 'the mirror is not printed back')
    }
    assert.equal(fetches, 0)
  })

  test('refuses a mirror that is not https or this machine, before anything is fetched', { skip: unpinnedBuilds }, async () => {
    for (const given of ['http://mirror.example.com', 'ftp://127.0.0.1', 'https://user:password@mirror.example.com', 'not an address']) {
      const result = await install(['electron'], { ...homeEnvironment(tempFolder('retest-install-home-')), RETEST_DOWNLOAD_MIRROR: given })
      assert.equal(result.code, 2, given)
      assert.match(result.stderr, /^error: RETEST_DOWNLOAD_MIRROR/, given)
      assert.ok(!result.stderr.includes('password'), 'the mirror is not printed back with its credentials')
    }
    assert.equal(fetches, 0)
  })

  test('says how a target runs the Electron build it installed', () => {
    const style = createStyle(false)
    const installed = (engine: 'electron'): string => {
      const pin = findPin(engine, 'mac-arm64')
      assert.ok(pin?.kind === 'archive')
      const inspection: BuildInspection = { pin, folder: `/cache/${engine}`, state: 'installed', problems: [], executablePath: `/cache/${engine}/build/${pin.executable.path}`, sha256: 'a'.repeat(64) }
      return describeResult(engine, { ok: true, action: 'installed', inspection }, style).trimEnd().split('\n').at(-1)?.trim() ?? ''
    }
    assert.equal(installed('electron'), 'An electron() target runs it once its executablePath names this path.')
  })

  test('exits as interrupted when stopped before it starts', { skip: unpinnedBuilds }, async () => {
    const controller = new AbortController()
    controller.abort()
    const result = await install(['electron'], homeEnvironment(tempFolder('retest-install-home-')), controller.signal)
    assert.equal(result.code, 130)
    assert.equal(fetches, 0)
  })

  test("Playwright's installer is the command of the playwright package at the release Retest drives, and another release is refused by name", () => {
    const manifest = '/app/node_modules/playwright/package.json'
    assert.equal(installerOf(manifest, { version: '1.65.1', bin: { playwright: 'cli.js' } }), join('/app/node_modules/playwright', 'cli.js'))
    assert.throws(() => installerOf(manifest, { version: '1.64.0', bin: { playwright: 'cli.js' } }), {
      message: `${manifest} is the playwright package at release 1.64.0, and Retest drives release 1.65.1, whose browsers another release's installer does not install`,
    })
    assert.throws(() => installerOf(manifest, { bin: { playwright: 'cli.js' } }), /at no release it names/)
  })
})

describe('licences and notice wording', () => {
  const signal = (): AbortSignal => new AbortController().signal
  const style = createStyle(false)
  const summaries = [
    'MIT and BSD, notices kept with the build',
    'BSD and Apache 2.0, notices kept with the build',
    'Apache 2.0 and BSD, notices kept with the build',
  ]
  // A machine Retest pins no build for, such as Linux x64, has no pin to name here.
  const noPins = pinnedBuilds.some((pin) => pin.platform === buildPlatform()) ? false : `unverified here: Retest pins no build for ${process.platform} ${process.arch}`

  test('install notice wording is exact', () => {
    const expected = [
      ['electron', 'Electron is open source; its licence notices are kept with the build, and `retest licences electron` prints them.'],
      ['webdriveragent', 'WebDriverAgent is open source; its licence notices are kept with the build, and `retest licences webdriveragent` prints them.'],
      ['mac2', 'The macOS executor is open source; its licence notices are kept with the build, and `retest licences mac2` prints them.'],
    ] as const
    for (const [engine, wording] of expected) {
      const pin = findPin(engine, 'mac-arm64')
      assert.ok(pin !== undefined)
      const text = installLicenceText(pin)
      assert.equal(text, wording)
      assert.doesNotMatch(text, /\/|SHA-256|[a-f0-9]{64}/)
    }
  })

  test('the install CLI prints its notice message once per named pin and hides detailed notice events', { skip: unpinnedBuilds || noPins }, async () => {
    const platform = buildPlatform()
    assert.ok(platform !== undefined)
    const { home, folders } = temporaryCache()
    const pins = pinnedBuilds.filter((pin) => pin.platform === platform)
    // Each folder is deliberately damaged before the install, so no archive or source build can start.
    for (const pin of pins) await mkdir(buildFolder(folders, pin), { recursive: true })
    const fake = fakeCli({ cwd: tempFolder('retest-notice-cli-'), env: { ...homeEnvironment(home), NO_COLOR: '1' } })
    assert.equal(await fake.cli(['install', ...pins.flatMap((pin) => [pin.engine, pin.engine])]), 2)
    assert.equal(fake.stderr.text, '')
    for (const pin of pins) {
      const message = installLicenceText(pin)
      assert.ok(message !== undefined)
      assert.equal(fake.stdout.text.split(message).length - 1, 1)
    }
    assert.doesNotMatch(fake.stdout.text, /Licence |Source https:|[a-f0-9]{64}/)
    assert.equal(fake.runs.length, 0)
  })

  test('the plain list gives exactly one short licence line per pin, without notice paths or hashes', () => {
    const folders = { browsers: '/cache/browsers', executors: '/cache/executors' }
    const pins = pinnedBuilds.filter((pin) => pin.platform === 'mac-arm64')
    const inspections: BuildInspection[] = pins.map((pin) => ({ pin, folder: buildFolder(folders, pin), state: 'missing', problems: [] }))
    const text = renderInspections({ platform: 'mac-arm64', folders, inspections, json: false, style })
    assert.deepEqual(text.split('\n').filter((line) => line.includes('notices kept')).map((line) => line.trim()), summaries)
    assert.doesNotMatch(text, /Licence |SHA-256|[a-f0-9]{64}|licenses\/|Source https:/)
    for (const pin of pins) if (pin.licences.inspected) for (const file of pin.licences.files) assert.ok(!text.includes(file.path))
  })

  test('the Windows list names the licences of the one Windows build, Electron', () => {
    const folders = { browsers: '/cache/browsers', executors: '/cache/executors' }
    const pins = pinnedBuilds.filter((pin) => pin.platform === 'win-x64')
    const inspections: BuildInspection[] = pins.map((pin) => ({ pin, folder: buildFolder(folders, pin), state: 'missing', problems: [] }))
    const text = renderInspections({ platform: 'win-x64', folders, inspections, json: false, style })
    assert.match(text, /^ {2}Pinned builds for Windows x64, in /m)
    assert.deepEqual(text.split('\n').filter((line) => line.includes('notices kept')).map((line) => line.trim()), ['MIT and BSD, notices kept with the build'])
  })

  test('the JSON list retains every notice fact when media is appended', () => {
    const folders = { browsers: '/cache/browsers', executors: '/cache/executors' }
    const pins = pinnedBuilds.filter((pin) => pin.platform === 'mac-arm64')
    const inspections: BuildInspection[] = pins.map((pin) => ({ pin, folder: buildFolder(folders, pin), state: 'missing', problems: [] }))
    const text = renderInspections({ platform: 'mac-arm64', folders, inspections, json: true, style })
    const media = { engine: 'media', version: '0.1.0', protocol: 2, target: 'aarch64-apple-darwin', state: 'missing', folder: '/cache/media', executablePath: '/cache/media/retest-media', problems: [] } as const
    const merged = renderMediaListing(text, media, true)
    const document = JSON.parse(merged) as { builds: { engine: string; licences?: BuildPin['licences'] }[] }
    assert.equal(document.builds.length, pins.length + 1)
    for (const pin of pins) {
      const build = document.builds.find((entry) => entry.engine === pin.engine)
      assert.deepEqual(build?.licences, pin.licences)
    }
    const malformed = JSON.parse(text) as { builds: { licences: { files: { sha256: string }[] } }[] }
    const first = malformed.builds[0]?.licences.files[0]
    assert.ok(first !== undefined)
    Object.assign(first, { sha256: 42 })
    assert.throws(() => renderMediaListing(JSON.stringify(malformed), media, true), /versioned document/)
  })

  test('licences alone lists notice-bearing pins and explains the read command, without reading a cache', async () => {
    const fake = fakeCli({ cwd: tempFolder('retest-licences-list-') })
    assert.equal(await fake.cli(['licences']), 0)
    assert.equal(fake.stderr.text, '')
    assert.equal(fake.stdout.text, listLicencePins(pinnedBuilds))
    assert.match(fake.stdout.text, /^Licence notices are kept with these pinned builds:\n/)
    assert.match(fake.stdout.text, /  electron \(mac-arm64\)  Electron 44\.5\.1: MIT and BSD, notices kept with the build\n/)
    assert.match(fake.stdout.text, /Run `retest licences <engine>` to read them\.\n$/)
    assert.doesNotMatch(fake.stdout.text, /SHA-256|[a-f0-9]{64}|licenses\//)
    assert.equal(fake.runs.length, 0)
    assert.equal(fake.loads.length, 0)
  })

  test('notices are named when the build is not installed, with the install command and where its source is published', async () => {
    const real = findPin('electron', 'mac-arm64')
    assert.ok(real?.kind === 'archive' && real.licences.inspected)
    const { folders } = temporaryCache()
    const result = await readLicenceNotices(real, folders, signal())
    assert.equal(result.complete, false)
    for (const file of real.licences.files) assert.ok(result.text.includes(`${file.path}: notice text is available only with the installed build.`))
    assert.doesNotMatch(result.text, /^--- /m)
    assert.ok(result.text.endsWith(`Run \`retest install electron\` to install the pinned build.\n\nSource ${real.archive.url}\n`), result.text)
  })

  test('an installed notice prints its exact text, and a missing or changed installed notice refuses reading', async () => {
    const { folders } = temporaryCache()
    const pin = standInPin({ sha256: 'a'.repeat(64) })
    const { folder } = await installStandIn(folders, pin, { size: 7, sha256: 'a'.repeat(64) })
    const result = await readLicenceNotices(pin, folders, signal())
    assert.deepEqual(result, { complete: true, text: `Licence notices for Stand-in 1.0.0 (mac-arm64)\n\n--- LICENSE (MIT) ---\n${standInLicence}\nSource https://example.invalid/releases/stand-in-1.0.0.zip\n` })
    await writeFile(join(folder, 'build/LICENSE'), 'different notice text')
    const changed = await readLicenceNotices(pin, folders, signal())
    assert.equal(changed.complete, false)
    assert.match(changed.text, /LICENSE.*SHA-256/)
    assert.ok(!changed.text.includes('different notice text'))
    await rm(join(folder, 'build/LICENSE'))
    const missing = await readLicenceNotices(pin, folders, signal())
    assert.equal(missing.complete, false)
    assert.match(missing.text, /LICENSE is missing\./)
  })

  test("an installed notice of any size prints whole once its checksum holds, as Electron's 20 MB Chromium licence page on each platform's pin", async () => {
    for (const platform of ['mac-arm64', 'win-x64'] as const) {
      const electron = findPin('electron', platform)
      assert.ok(electron?.kind === 'archive' && electron.licences.inspected)
      // Notices of the sizes Electron's are, standing in for their bytes: its page is past the 16 MiB a notice was once held to.
      // LICENSE is the stand-in build's own, which installStandIn writes.
      const texts = new Map(electron.licences.files.map((file) => [file.path, file.path === 'LICENSES.chromium.html' ? `<html>${'licence text, '.repeat(1_600_000)}</html>\n` : standInLicence]))
      assert.ok((texts.get('LICENSES.chromium.html') ?? '').length > 20 * 1024 * 1024)
      const { folders } = temporaryCache()
      const pin = standInPin({ sha256: 'f'.repeat(64) }, { platform, licences: { inspected: true, files: electron.licences.files.map((file) => ({ ...file, sha256: sha256Hex(texts.get(file.path) ?? '') })) } })
      await writeEntries(join(buildFolder(folders, pin), 'build'), Object.fromEntries(texts))
      await installStandIn(folders, pin, { size: 7, sha256: 'f'.repeat(64) })
      const result = await readLicenceNotices(pin, folders, signal())
      assert.equal(result.complete, true, result.text.slice(-500))
      for (const file of electron.licences.files) assert.ok(result.text.includes(`--- ${file.path} (${file.licence}) ---\n${texts.get(file.path) ?? ''}`), `${platform} ${file.path} is printed whole`)
    }
  })

  describe('reading a notice against its checksum', () => {
    // A notice's bytes as an opened file reads them, by position, with every read it was asked for written down.
    function reader(first: Buffer, second: Buffer = first): { readonly read: Parameters<typeof readCheckedNotice>[0]; readonly lengths: number[] } {
      const lengths: number[] = []
      let passes = 0
      return {
        lengths,
        read: async (buffer, offset, length, position) => {
          if (position === 0) passes += 1
          lengths.push(length)
          const bytes = passes > 1 ? second : first
          const count = Math.max(0, Math.min(length, bytes.length - position))
          bytes.copy(buffer, offset, position, position + count)
          return { bytesRead: count }
        },
      }
    }
    const notice = Buffer.from('x'.repeat(3 * 1024 * 1024 + 5))
    const checksum = sha256Hex(notice)

    test('keeps the bytes when both readings have the checksum', async () => {
      const { read } = reader(notice)
      const checked = await readCheckedNotice(read, notice.length, checksum, signal())
      assert.ok(checked.ok)
      assert.ok(checked.bytes.equals(notice))
    })

    test('holds no more than a chunk of bytes with another checksum, and never reads them a second time', async () => {
      const other = Buffer.from('y'.repeat(notice.length))
      const { read, lengths } = reader(other)
      assert.deepEqual(await readCheckedNotice(read, other.length, checksum, signal()), { ok: false, problem: 'notice checksum does not match' })
      assert.ok(lengths.every((length) => length <= 1024 * 1024), `reads of ${lengths.join(', ')} bytes`)
    })

    test('refuses bytes that changed between the readings, a file that grew or shrank, and a stopped reading', async () => {
      const { read } = reader(notice, Buffer.from('z'.repeat(notice.length)))
      assert.deepEqual(await readCheckedNotice(read, notice.length, checksum, signal()), { ok: false, problem: 'notice changed while read' })
      assert.deepEqual(await readCheckedNotice(reader(notice).read, notice.length - 1, checksum, signal()), { ok: false, problem: 'notice changed size while read' })
      assert.deepEqual(await readCheckedNotice(reader(notice).read, notice.length + 1, checksum, signal()), { ok: false, problem: 'notice changed size while read' })
      const controller = new AbortController()
      controller.abort()
      assert.deepEqual(await readCheckedNotice(reader(notice).read, notice.length, checksum, controller.signal), { ok: false, problem: 'reading was stopped' })
    })
  })

  test('a notice symlink refuses reading instead of following it', async () => {
    const { folders } = temporaryCache()
    const pin = standInPin({ sha256: 'c'.repeat(64) })
    const { folder } = await installStandIn(folders, pin, { size: 7, sha256: 'c'.repeat(64) })
    const outside = join(tempFolder('retest-notice-outside-'), 'secret.txt')
    await writeFile(outside, 'outside contents must not be printed')
    await rm(join(folder, 'build/LICENSE'))
    await symlink(outside, join(folder, 'build/LICENSE'))
    const result = await readLicenceNotices(pin, folders, signal())
    assert.equal(result.complete, false)
    assert.match(result.text, /LICENSE.*link/)
    assert.ok(!result.text.includes('outside contents must not be printed'))
  })

  test('licences help and usage errors describe only the implemented command', async () => {
    for (const args of [['help', 'licences'], ['licences', '--help']]) {
      const fake = fakeCli({ cwd: tempFolder('retest-licences-help-') })
      assert.equal(await fake.cli(args), 0)
      assert.match(fake.stdout.text, /^Usage\n  retest licences \[engine\]\n/)
      assert.match(fake.stdout.text, /Nothing is downloaded\./)
      assert.doesNotMatch(fake.stdout.text, /--json|--install/)
    }
    for (const [args, message] of [
      [['licences', 'electron', 'mac2'], 'licences takes one engine at most.'],
      [['licences', 'electorn'], 'Unknown engine electorn. Did you mean electron?'],
      [['licences', '--json'], 'Unknown option --json.'],
    ] as const) {
      const fake = fakeCli({ cwd: tempFolder('retest-licences-usage-') })
      assert.equal(await fake.cli(args), 2)
      assert.equal(fake.stdout.text, '')
      assert.equal(fake.stderr.text, `error: ${message}\nSee retest help licences.\n`)
    }
  })

  test('the licences CLI uses the caller cache and never starts a run', { skip: unpinnedBuilds }, async () => {
    const platform = buildPlatform()
    assert.ok(platform !== undefined)
    const { home, folders } = temporaryCache()
    const pin = findPin('electron', platform) ?? findPin('electron', 'mac-arm64')
    assert.ok(pin !== undefined)
    await mkdir(buildFolder(folders, pin), { recursive: true })
    const fake = fakeCli({ cwd: tempFolder('retest-licences-cache-'), env: homeEnvironment(home) })
    assert.equal(await fake.cli(['licences', 'electron']), 2)
    assert.ok(fake.stdout.text.includes(buildFolder(folders, pin)))
    assert.match(fake.stdout.text, /holds no build\.json/)
    assert.doesNotMatch(fake.stdout.text, /^--- /m)
    assert.equal(fake.runs.length, 0)
    assert.equal(fake.loads.length, 0)
  })

  test('licences returns interrupted before reading or printing when already cancelled', async () => {
    const controller = new AbortController()
    controller.abort()
    for (const args of [['licences'], ['licences', 'electron']]) {
      const fake = fakeCli({ cwd: tempFolder('retest-licences-cancelled-'), signal: controller.signal })
      assert.equal(await fake.cli(args), 130)
      assert.equal(fake.stdout.text, '')
      assert.equal(fake.stderr.text, '')
      assert.equal(fake.runs.length, 0)
    }
  })
})
