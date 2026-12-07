import type { BuildEngine, BuildPlatform, CacheFolders } from '../install/builds.ts'
import type { Command } from '../command.ts'
import { buildEngines, buildPlatform, cacheFolders, cacheVariable, findPin, inspectBuilds, unpinnedMessage } from '../install/builds.ts'
import { createStyle } from '../../reporters/style.ts'
import { interruptedExitCode } from '../../runner/outcome.ts'
import { listWords } from '../../shared/list-words.ts'
import { flag, value, parseArguments } from '../arguments.ts'
import { CliError, UsageError } from '../errors.ts'
import { describeBrowserInstall, installedBrowsers, isInstalledBrowser, type InstalledBrowser } from '../install/browser-install.ts'
import { describeResult, installLicenceText, licenceLines, renderInspections } from '../install/report.ts'
import { suggest } from '../suggest.ts'
import { shouldUseColor, terminalMarks } from '../terminal.ts'

type InstallEngine = BuildEngine | InstalledBrowser | 'media' | 'supervisor'

const installEngines: readonly InstallEngine[] = [...installedBrowsers, ...buildEngines, 'media', 'supervisor']

// The column the engine's name fills in every install's line.
const engineColumn = 17

const options = {
  'with-deps': flag("With a browser, install the system libraries it needs too, as Playwright's installer does on Linux"),
  'media-binary': value({ placeholder: '<path>', description: 'Install a prebuilt media binary only if its exact build has a pinned checksum' }),
  'media-mirror': value({ placeholder: '<url>', description: 'Install a pinned prebuilt media binary from this mirror; checksums still apply' }),
  offline: flag('Build media with cargo --offline, using already cached pinned crates'),
  list: flag('List the pinned builds for this machine and what the cache holds. Nothing is downloaded'),
  verify: flag("With --list, read each installed build's files again and compare them with the install record"),
  json: flag('With --list, print one JSON document'),
}

export const installCommand: Command = {
  name: 'install',
  usage: '[engine...] | --list [options]',
  summary: 'Install the browsers and pinned builds a run needs, or list what this machine holds',
  description: [
    'Installs each browser named, chromium, firefox, webkit, chrome or msedge, with the installer of Playwright 1.65.1,',
    'the release Retest drives, where that installer puts it. With no engine named, installs chromium.',
    'Retest keeps what it builds in its cache. On macOS that is ~/Library/Caches/retest.',
    'On Linux it is $XDG_CACHE_HOME/retest, or ~/.cache/retest when that is not set.',
    'On Windows it is %LOCALAPPDATA%\\retest. Nothing is downloaded unless install runs:',
    'run, doctor and --list never download. The native executors are built on this Mac from their pinned commits,',
    'from the checkouts a native run builds from; nothing is cloned. install media builds the shipped Rust crate',
    'with cargo --locked.',
    'Media needs Rust 1.88 or later and the host ffmpeg. --media-binary and --media-mirror refuse without an exact pin.',
    'install supervisor builds the shipped Rust crate that ends what Retest starts on Windows, with Rust 1.88 or later.',
  ].join('\n'),
  options,
  notes: `Engines: ${installEngines.join(', ')}.\nExit codes: 0 every engine named is installed, 2 one is not, or --list found a build folder that does not match or that Retest did not install, 130 interrupted, 143 stopped by SIGTERM.`,
  async run(args, dependencies) {
    const parsed = parseArguments(options, args)
    const listing = parsed.flag('list')
    if (!listing && (parsed.flag('verify') || parsed.flag('json'))) throw new UsageError('--verify and --json go with --list.')
    if (listing && parsed.positionals.length > 0) throw new UsageError(`--list takes no engines, received ${parsed.positionals.join(' ')}.`)
    const engines = listing ? [] : readEngines(parsed.positionals)
    if ((parsed.value('media-binary') !== undefined || parsed.value('media-mirror') !== undefined || parsed.flag('offline')) && (listing || engines.length !== 1 || engines[0] !== 'media')) throw new UsageError('Media build options require install media alone.')
    if (parsed.flag('with-deps') && (listing || !engines.some(isInstalledBrowser))) throw new UsageError('--with-deps goes with a browser to install.')
    // A browser is Playwright's, for any machine Playwright installs on; a pinned build is for the machines Retest pins.
    const platform = buildPlatform()
    // Retest's cache holds the builds it pins; Playwright's installer keeps the browsers in a folder of its own, so an
    // install of browsers alone needs no cache of Retest's.
    const found = cacheFolders(dependencies.env)
    const cache = (): CacheFolders => {
      if (found === undefined) throw new CliError(`${cacheVariable()} is not set to an absolute folder, so Retest has no cache folder to install into or read.`)
      return found
    }
    if (listing || !engines.every(isInstalledBrowser)) cache()
    const style = createStyle(shouldUseColor(dependencies.stdout, dependencies.env), terminalMarks(dependencies.stdout, dependencies.env))
    // The installers and their listings load only when install runs, not with every other command.
    const [{ installBrowser }, { installExecutor }, { installMedia }, { inspectMedia }, { renderMediaInstall, renderMediaListing }, { installSupervisor }, { inspectSupervisor }, { renderSupervisorInstall, renderSupervisorListing }] = await Promise.all([
      import('../install/browser-install.ts'),
      import('../install/install-executor.ts'),
      import('../install/media-install.ts'),
      import('../install/media-record.ts'),
      import('../install/media-report.ts'),
      import('../install/supervisor-install.ts'),
      import('../install/supervisor-record.ts'),
      import('../install/supervisor-report.ts'),
    ])
    if (listing) {
      const known = pinnedPlatform(platform)
      const folders = cache()
      const inspections = await inspectBuilds(known, folders, { verify: parsed.flag('verify') })
      const media = await inspectMedia(dependencies.env, { verify: parsed.flag('verify') })
      const supervisor = await inspectSupervisor(dependencies.env, { verify: parsed.flag('verify') })
      dependencies.stdout.write(renderSupervisorListing(renderMediaListing(renderInspections({ platform: known, folders, inspections, json: parsed.flag('json'), style }), media, parsed.flag('json')), supervisor, parsed.flag('json')))
      return supervisor?.state === 'damaged' || media?.state === 'damaged' || media?.state === 'unverifiable' || inspections.some((inspection) => inspection.state === 'damaged' || inspection.state === 'unverifiable') ? 2 : 0
    }
    const home = dependencies.env['HOME'] ?? ''
    let failed = false
    for (const engine of engines) {
      if (dependencies.signal.aborted) break
      if (engine === 'supervisor') {
        const result = await installSupervisor({ env: dependencies.env, signal: dependencies.signal, version: dependencies.version, report: (line) => void dependencies.stdout.write(`  ${style.dim(line)}\n`) })
        dependencies.stdout.write(renderSupervisorInstall(result, style.marks))
        if (!result.ok) failed = true
        continue
      }
      if (isInstalledBrowser(engine)) {
        const result = await installBrowser({ browser: engine, withDeps: parsed.flag('with-deps'), env: dependencies.env, signal: dependencies.signal })
        dependencies.stdout.write(describeBrowserInstall(engine, result, style, engineColumn))
        if (!result.ok) failed = true
        continue
      }
      if (engine === 'media') {
        const result = await installMedia({ env: dependencies.env, signal: dependencies.signal, version: dependencies.version, report: (line) => void dependencies.stdout.write(`  ${style.dim(line)}\n`), binary: parsed.value('media-binary'), mirror: parsed.value('media-mirror'), offline: parsed.flag('offline') })
        dependencies.stdout.write(renderMediaInstall(result, style.marks))
        if (!result.ok) failed = true
        continue
      }
      const pin = platform === undefined ? undefined : findPin(engine, platform)
      if (pin === undefined) {
        failed = true
        const message = platform === undefined ? `Retest builds the ${engine} executor only on macOS arm64. This machine is ${thisMachine()}.` : unpinnedMessage(engine, platform)
        dependencies.stdout.write(describeResult(engine, { ok: false, message, stopped: false }, style))
        continue
      }
      const notices = installLicenceText(pin)
      if (notices !== undefined) dependencies.stdout.write(`  ${notices}\n`)
      const detail = new Set(licenceLines(pin))
      const report = (line: string): void => {
        if (!detail.has(line)) dependencies.stdout.write(`  ${style.dim(line)}\n`)
      }
      const result = await installExecutor({ pin, folders: cache(), home, signal: dependencies.signal, report })
      dependencies.stdout.write(describeResult(engine, result, style))
      if (!result.ok) failed = true
    }
    if (dependencies.signal.aborted) return interruptedExitCode(dependencies.signal)
    return failed ? 2 : 0
  },
}

// An install that names nothing installs what a chromium() target with no executablePath runs.
function readEngines(names: readonly string[]): InstallEngine[] {
  const engines: InstallEngine[] = []
  for (const name of names.length === 0 ? ['chromium'] : names) {
    const engine = installEngines.find((candidate) => candidate === name)
    if (engine === undefined) {
      const guess = suggest(name, installEngines)
      throw new UsageError(`Unknown engine ${name}.${guess === undefined ? ` The engines are ${listWords(installEngines, 'and')}.` : ` Did you mean ${guess}?`}`)
    }
    if (!engines.includes(engine)) engines.push(engine)
  }
  // On Windows every other install runs its tools in a job the supervisor makes, so the supervisor is built first.
  return engines.includes('supervisor') ? ['supervisor', ...engines.filter((engine) => engine !== 'supervisor')] : engines
}

function pinnedPlatform(platform: BuildPlatform | undefined): BuildPlatform {
  if (platform === undefined) throw new CliError(`No builds are pinned for ${thisMachine()}.`)
  return platform
}

function thisMachine(): string {
  return `${process.platform} ${process.arch}`
}
