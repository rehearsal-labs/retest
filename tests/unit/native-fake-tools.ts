import type { TestContext } from 'node:test'
import type { NativeTools } from '../../src/native/processes.ts'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { closeSync, constants, openSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isPlainObject, parse, s } from '../../src/protocol/schema.ts'
import { alive, readApps, readJsonFile, solidPng } from './native-fake-executor.ts'

const toolMain = fileURLToPath(new URL('./native-fake-tool.ts', import.meta.url))
const names = { xcrun: 'xcrun', xcodebuild: 'xcodebuild', plutil: 'plutil', git: 'git', codesign: 'codesign', ps: 'ps', lsappinfo: 'lsappinfo', swVers: 'sw_vers', automationModeTool: 'automationmodetool', osascript: 'osascript', screencapture: 'screencapture', lsof: 'lsof' } as const
type FakeToolName = (typeof names)[keyof typeof names]

const runnerAppCdHash = Buffer.from('WebDriverAgentRunner-Runner.app').toString('hex').slice(0, 40)
const defaultAutomation = 'Automation Mode is disabled.\nThis device DOES NOT REQUIRE user authentication to enable Automation Mode.'

/** A folder of fake macOS tools and the state they share, removed after the test with everything they started. */
export type FakeTools = { readonly root: string; readonly tools: NativeTools; configure(config: Record<string, unknown>): Promise<void>; calls(): Promise<{ tool: string; args: string[] }[]> }

// Writes pre-rendered fast-path files for pure-/bin/sh tool stubs, keeping tools-copy.json in sync with tools.json so
// any external direct edit to tools.json automatically falls back to Node.
async function writeFastConfig(root: string, config: Record<string, unknown>, writeToolsJson: boolean): Promise<void> {
  const fast = join(root, 'fast')
  const json = JSON.stringify(config)
  const setFlag = (file: string, on: boolean): Promise<void> =>
    on ? writeFile(join(fast, file), '') : rm(join(fast, file), { force: true })
  const xcodeBuild = typeof config['xcodeBuild'] === 'string' ? config['xcodeBuild'] : '17F42'
  const xcodeVersion = typeof config['xcodeVersion'] === 'string' ? config['xcodeVersion'] : '26.5'
  const safeXcodeBuild = !/["\\\n\r\t]/.test(xcodeBuild)
  const automation = typeof config['automation'] === 'string' ? config['automation'] : defaultAutomation
  const running = Array.isArray(config['lsappinfoRunning'])
    ? config['lsappinfoRunning'].filter((entry): entry is string => typeof entry === 'string')
    : []
  const rawRuntimes = Array.isArray(config['runtimes'])
    ? config['runtimes'].filter((item): item is { version: string; build: string } => isPlainObject(item) && typeof item['version'] === 'string' && typeof item['build'] === 'string')
    : undefined
  const runtimes = rawRuntimes ?? [{ version: '26.5', build: '23F77' }]
  const runtimesJson = JSON.stringify({
    runtimes: runtimes.map((runtime) => ({
      identifier: `com.apple.CoreSimulator.SimRuntime.iOS-${runtime.version.replace('.', '-')}`,
      name: `iOS ${runtime.version}`,
      version: runtime.version,
      buildversion: runtime.build,
      platform: 'iOS',
      isAvailable: true,
    })),
  })
  const simctl = isPlainObject(config['simctl']) ? config['simctl'] : undefined
  const simctlClean = (command: string): boolean => {
    const step = simctl?.[command]
    if (!isPlainObject(step)) return true
    return step['delayMs'] === undefined && step['fail'] === undefined && step['hang'] !== true
  }
  await Promise.all([
    writeFile(join(fast, 'automation.txt'), `${automation}\n`),
    writeFile(join(fast, 'xcode-version.txt'), `Xcode ${xcodeVersion}\nBuild version ${xcodeBuild}\n`),
    safeXcodeBuild ? writeFile(join(fast, 'xcode-build.txt'), xcodeBuild) : rm(join(fast, 'xcode-build.txt'), { force: true }),
    setFlag('xcode-fail', config['executorStart'] === 'fail' && config['xcodebuildReplacesRecord'] !== true),
    setFlag('git-dirty', config['dirtySource'] === true),
    setFlag('git-untracked', config['untrackedSource'] === true),
    setFlag('ps-fails', config['psFails'] === true),
    setFlag('lsappinfo-fails', config['lsappinfoFails'] === true),
    writeFile(join(fast, 'lsappinfo-running.txt'), running.length === 0 ? '' : `${running.join('\n')}\n`),
    writeFile(join(fast, 'runtimes.json'), runtimesJson),
    setFlag('simctl-list-ok', simctlClean('list')),
    setFlag('simctl-get-app-container-ok', simctlClean('get_app_container')),
    setFlag('simctl-io-ok', simctlClean('io')),
  ])
  await writeFile(join(fast, 'tools-copy.json'), json)
  if (writeToolsJson) await writeFile(join(root, 'tools.json'), json)
}

const fastHelpers = [
  "_NL='",
  "'",
  '_fast_log() {',
  '  _t=$1; shift',
  '  _out="{\\"tool\\":\\"$_t\\",\\"args\\":["',
  "  _sep=''",
  '  for _a in "$@"; do',
  '    case "$_a" in',
  '      *\\"*|*\\\\*|*"$_NL"*|*[[:cntrl:]]*) return 1 ;;',
  '    esac',
  '    _out="${_out}${_sep}\\"${_a}\\""',
  "    _sep=','",
  '  done',
  '  printf \'%s]}\\n\' "$_out" >> "$FAKE_NATIVE_ROOT/calls.jsonl"',
  '  return 0',
  '}',
  '_config_fresh() {',
  '  [ ! -f "$FAKE_NATIVE_ROOT/tools.json" ] || cmp -s "$FAKE_NATIVE_ROOT/tools.json" "$FAKE_NATIVE_ROOT/fast/tools-copy.json"',
  '}',
]

function fastPathLines(name: FakeToolName): readonly string[] {
  switch (name) {
    case 'sw_vers':
      return [
        ...fastHelpers,
        'if _fast_log sw_vers "$@"; then',
        '  if [ "${1-}" = "-productVersion" ]; then printf \'27.0.1\\n\'; else printf \'26A434\\n\'; fi',
        '  exit 0',
        'fi',
      ]
    case 'automationmodetool':
      return [
        ...fastHelpers,
        'if _config_fresh && _fast_log automationmodetool "$@"; then',
        '  cat "$FAKE_NATIVE_ROOT/fast/automation.txt"',
        '  exit 0',
        'fi',
      ]
    case 'codesign':
      return [
        ...fastHelpers,
        "_last=''",
        'for _a in "$@"; do _last=$_a; done',
        'case "$_last" in',
        '  WebDriverAgentRunner-Runner.app|*/WebDriverAgentRunner-Runner.app)',
        '    if _fast_log codesign "$@"; then',
        `      printf 'Identifier=io.appium.WebDriverAgentRunner.xctrunner\\nCDHash=${runnerAppCdHash}\\nSignature=adhoc\\n' >&2`,
        '      exit 0',
        '    fi',
        '    ;;',
        'esac',
      ]
    case 'plutil':
      return [
        ...fastHelpers,
        "_last=''",
        'for _a in "$@"; do _last=$_a; done',
        'if [ "${1-}" != "-extract" ]; then',
        '  if [ -f "$_last" ] && _fast_log plutil "$@"; then',
        '    cat "$_last"',
        '    exit 0',
        '  fi',
        'elif [ -f "$_last" ] && [ -n "${2-}" ]; then',
        '  _content=$(cat "$_last")',
        '  case "$_content" in',
        '    *"\\"$2\\":\\""*)',
        '      _rest=${_content#*"\\"$2\\":\\""}',
        '      _val=${_rest%%\\"*}',
        '      case "$_val" in',
        '        *\\\\*) ;;',
        '        *)',
        '          if _fast_log plutil "$@"; then',
        '            printf \'%s\\n\' "$_val"',
        '            exit 0',
        '          fi',
        '          ;;',
        '      esac',
        '      ;;',
        '  esac',
        'fi',
      ]
    case 'git':
      return [
        ...fastHelpers,
        'if _config_fresh; then',
        "  _folder=''",
        "  _prev=''",
        '  _revparse=0',
        '  _untracked_flag=0',
        '  for _a in "$@"; do',
        '    if [ -z "$_folder" ] && [ "$_prev" = "-C" ]; then _folder=$_a; fi',
        '    if [ "$_a" = "rev-parse" ]; then _revparse=1; fi',
        '    if [ "$_a" = "--untracked-files=all" ]; then _untracked_flag=1; fi',
        '    _prev=$_a',
        '  done',
        '  if [ ! -f "$_folder/.fake-git.json" ]; then',
        '    if _fast_log git "$@"; then',
        '      printf \'fatal: not a git repository\\n\' >&2',
        '      exit 128',
        '    fi',
        '  else',
        '    _content=$(cat "$_folder/.fake-git.json")',
        '    case "$_content" in',
        '      \'{"head":"\'*\'"}\')',
        '        _head=${_content#\'{"head":"\'}',
        '        _head=${_head%\'"}\'}',
        '        case "$_head" in',
        '          *\\"*|*\\\\*) ;;',
        '          *)',
        '            if _fast_log git "$@"; then',
        '              if [ "$_revparse" = "1" ]; then',
        '                printf \'%s\\n\' "$_head"',
        '              else',
        '                if [ -f "$FAKE_NATIVE_ROOT/fast/git-dirty" ]; then printf \' M WebDriverAgentLib/FBSession.m\\n\'; fi',
        '                if [ "$_untracked_flag" = "1" ] && [ -f "$FAKE_NATIVE_ROOT/fast/git-untracked" ]; then printf \'?? WebDriverAgentLib/Extra.m\\n\'; fi',
        '              fi',
        '              exit 0',
        '            fi',
        '            ;;',
        '        esac',
        '        ;;',
        '    esac',
        '  fi',
        'fi',
      ]
    case 'xcodebuild':
      return [
        ...fastHelpers,
        'if _config_fresh; then',
        '  _ver=0',
        '  for _a in "$@"; do',
        '    if [ "$_a" = "-version" ]; then _ver=1; fi',
        '  done',
        '  if [ "$_ver" = "1" ]; then',
        '    if _fast_log xcodebuild "$@"; then',
        '      cat "$FAKE_NATIVE_ROOT/fast/xcode-version.txt"',
        '      exit 0',
        '    fi',
        '  elif [ "${1-}" = "build-for-testing" ] && [ -f "$FAKE_NATIVE_ROOT/fast/xcode-build.txt" ]; then',
        "    _derived=''",
        "    _dest=''",
        "    _prev=''",
        '    for _a in "$@"; do',
        '      if [ -z "$_derived" ] && [ "$_prev" = "-derivedDataPath" ]; then _derived=$_a; fi',
        '      if [ -z "$_dest" ] && [ "$_prev" = "-destination" ]; then _dest=$_a; fi',
        '      _prev=$_a',
        '    done',
        '    if [ -n "$_derived" ] && _fast_log xcodebuild "$@"; then',
        '      _xb=$(cat "$FAKE_NATIVE_ROOT/fast/xcode-build.txt")',
        '      _products="$_derived/Build/Products"',
        '      case "$_dest" in',
        '        *iOS*)',
        '          _folder="$_products/Debug-iphonesimulator"',
        '          _info="$_folder/WebDriverAgentRunner-Runner.app/PlugIns/WebDriverAgentRunner.xctest/Info.plist"',
        "          _sdk='iphonesimulator26.5'",
        "          _run='WebDriverAgentRunner_iphonesimulator26.5-arm64-x86_64.xctestrun'",
        '          ;;',
        '        *)',
        '          _folder="$_products/Debug"',
        '          _info="$_folder/WebDriverAgentRunner-Runner.app/Contents/PlugIns/WebDriverAgentRunner.xctest/Contents/Info.plist"',
        "          _sdk='macosx26.5'",
        "          _run='WebDriverAgentRunner_macosx26.5-arm64.xctestrun'",
        '          ;;',
        '      esac',
        '      mkdir -p "$(dirname "$_info")"',
        '      printf \'{"DTXcodeBuild":"%s","DTSDKName":"%s"}\' "$_xb" "$_sdk" > "$_info"',
        '      printf \'fake runner binary\' > "$_folder/WebDriverAgentRunner-Runner.app/runner"',
        '      printf \'fake test run\' > "$_products/$_run"',
        '      printf \'** TEST BUILD SUCCEEDED **\\n\'',
        '      exit 0',
        '    fi',
        '  elif [ "${1-}" = "test-without-building" ] && [ -f "$FAKE_NATIVE_ROOT/fast/xcode-fail" ]; then',
        '    if _fast_log xcodebuild "$@"; then',
        '      printf \'** TEST EXECUTE FAILED **\\n\'',
        '      exit 65',
        '    fi',
        '  fi',
        'fi',
      ]
    case 'xcrun':
      return [
        ...fastHelpers,
        'if _config_fresh && [ "${1-}" = "simctl" ]; then',
        '  if [ "${2-}" = "list" ] && [ -f "$FAKE_NATIVE_ROOT/fast/simctl-list-ok" ]; then',
        '    if [ "${3-}" = "runtimes" ] && [ -f "$FAKE_NATIVE_ROOT/fast/runtimes.json" ]; then',
        '      if _fast_log xcrun "$@"; then',
        '        cat "$FAKE_NATIVE_ROOT/fast/runtimes.json"',
        '        exit 0',
        '      fi',
        '    elif [ "${3-}" = "devicetypes" ]; then',
        '      if _fast_log xcrun "$@"; then',
        '        printf \'{"devicetypes":[{"identifier":"com.apple.CoreSimulator.SimDeviceType.iPhone-17","name":"iPhone 17"}]}\'',
        '        exit 0',
        '      fi',
        '    elif [ "${3-}" = "devices" ] && [ ! -f "$FAKE_NATIVE_ROOT/devices.json" ]; then',
        '      if _fast_log xcrun "$@"; then',
        '        printf \'{"devices":{}}\'',
        '        exit 0',
        '      fi',
        '    fi',
        '  elif [ "${2-}" = "get_app_container" ] && [ -f "$FAKE_NATIVE_ROOT/fast/simctl-get-app-container-ok" ]; then',
        '    if _fast_log xcrun "$@"; then',
        '      _container="$FAKE_NATIVE_ROOT/containers/${3-}/${4-}.app"',
        '      if [ -e "$_container" ]; then',
        '        printf \'%s\\n\' "$_container"',
        '        exit 0',
        '      else',
        '        printf \'No such app\\n\' >&2',
        '        exit 2',
        '      fi',
        '    fi',
        '  elif [ "${2-}" = "io" ] && [ -f "$FAKE_NATIVE_ROOT/fast/simctl-io-ok" ]; then',
        "    _last=''",
        '    for _a in "$@"; do _last=$_a; done',
        '    if [ -n "$_last" ] && _fast_log xcrun "$@"; then',
        '      cp "$FAKE_NATIVE_ROOT/fast/solid-12x26.png" "$_last"',
        '      exit 0',
        '    fi',
        '  fi',
        'fi',
      ]
    case 'ps':
      return [
        ...fastHelpers,
        'if _config_fresh; then',
        '  if [ -f "$FAKE_NATIVE_ROOT/fast/ps-fails" ]; then',
        '    if _fast_log ps "$@"; then',
        '      printf \'ps: could not run\\n\' >&2',
        '      exit 1',
        '    fi',
        '  elif [ ! -f "$FAKE_NATIVE_ROOT/processes.json" ] && [ ! -f "$FAKE_NATIVE_ROOT/apps.json" ]; then',
        '    _has_p=0',
        '    for _a in "$@"; do',
        '      if [ "$_a" = "-p" ]; then _has_p=1; fi',
        '    done',
        '    if [ "$_has_p" = "0" ] && _fast_log ps "$@"; then',
        '      printf \'\\n\'',
        '      exit 0',
        '    fi',
        '  fi',
        'fi',
      ]
    case 'lsappinfo':
      return [
        ...fastHelpers,
        'if _config_fresh; then',
        '  if [ -f "$FAKE_NATIVE_ROOT/fast/lsappinfo-fails" ]; then',
        '    if _fast_log lsappinfo "$@"; then',
        '      printf \'lsappinfo: could not run\\n\' >&2',
        '      exit 1',
        '    fi',
        '  elif [ "${1-}" = "find" ] && [ ! -f "$FAKE_NATIVE_ROOT/apps.json" ]; then',
        '    if _fast_log lsappinfo "$@"; then',
        '      _wanted=${2#bundleid=}',
        '      if [ -s "$FAKE_NATIVE_ROOT/fast/lsappinfo-running.txt" ] && grep -Fxq -- "$_wanted" "$FAKE_NATIVE_ROOT/fast/lsappinfo-running.txt"; then',
        '        printf \'ASN:0x0-0x1-"%s":\\n\' "$_wanted"',
        '      fi',
        '      exit 0',
        '    fi',
        '  fi',
        'fi',
      ]
    case 'osascript':
    case 'screencapture':
    case 'lsof':
      return []
  }
}

/**
 * Writes the fake tools into a new folder: each a shell wrapper that keeps its identity while handling stateless calls
 * directly in `/bin/sh` and running `native-fake-tool.ts` for stateful or long-lived calls.
 * After the test, every app process, runner app and hung child they started is ended and the folder removed.
 */
export async function fakeTools(t: TestContext): Promise<FakeTools> {
  const root = await mkdtemp(join(tmpdir(), 'retest-native-fake-'))
  await Promise.all([mkdir(join(root, 'bin')), mkdir(join(root, 'fast'))])
  const node = `${quoteShellArgument(process.execPath)} --conditions=retest-source ${quoteShellArgument(toolMain)}`
  await Promise.all([
    writeFile(join(root, 'fast', 'solid-12x26.png'), solidPng(12, 26)),
    writeFastConfig(root, {}, false),
    ...Object.values(names).map(async (name) => {
      const path = join(root, 'bin', name)
      const script = [
        '#!/bin/sh',
        `export FAKE_NATIVE_ROOT=${quoteShellArgument(root)}`,
        ...fastPathLines(name),
        "task_child=''",
        'trap \'trap - TERM; if [ -n "$task_child" ]; then kill -TERM "$task_child" 2>/dev/null || :; wait "$task_child" 2>/dev/null || :; fi; exit 143\' TERM',
        'case "${1-}" in',
        `  runner-app|runner-app-silent) ${node} "$@" & ;;`,
        `  *) ${node} ${quoteShellArgument(name)} "$@" & ;;`,
        'esac',
        'task_child=$!',
        'wait "$task_child"',
        'task_status=$?',
        "task_child=''",
        'exit "$task_status"',
        '',
      ].join('\n')
      await writeFile(path, script)
      await chmod(path, 0o755)
    }),
  ])
  const tools: NativeTools = {
    xcrun: join(root, 'bin', names.xcrun),
    xcodebuild: join(root, 'bin', names.xcodebuild),
    plutil: join(root, 'bin', names.plutil),
    git: join(root, 'bin', names.git),
    codesign: join(root, 'bin', names.codesign),
    ps: join(root, 'bin', names.ps),
    lsappinfo: join(root, 'bin', names.lsappinfo),
    swVers: join(root, 'bin', names.swVers),
    automationModeTool: join(root, 'bin', names.automationModeTool),
    osascript: join(root, 'bin', names.osascript),
    screencapture: join(root, 'bin', names.screencapture),
    lsof: join(root, 'bin', names.lsof),
    // The kernel lock is the system's own: its behaviour is what the desktop lock stands on.
    lockf: '/usr/bin/lockf',
  }
  t.after(async () => {
    for (const pid of await startedProcesses(root)) if (alive(pid)) process.kill(pid, 'SIGKILL')
    await rm(root, { recursive: true, force: true })
  })
  return {
    root,
    tools,
    configure: (config) => writeFastConfig(root, config, true),
    calls: async () => {
      const text = await readFile(join(root, 'calls.jsonl'), 'utf8').catch(() => '')
      const callSchema = s.object({ tool: s.string(), args: s.array(s.string()) })
      return text.trim().split('\n').filter((line) => line.length > 0).flatMap((line) => {
        const parsed = parse(callSchema, JSON.parse(line))
        return parsed.ok ? [parsed.value] : []
      })
    },
  }
}

/**
 * A live process's start as `ps` reads it in the C locale, one-spaced, as Retest records it.
 *
 * @example processStart(process.pid) // 'Mon Oct 5 11:18:31 2026'
 */
export function processStart(pid: number): string {
  const read = spawnSync('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', LC_ALL: 'C', TZ: 'UTC0' } })
  const start = read.stdout.trim().replace(/\s+/g, ' ')
  if (read.status !== 0 || start === '') throw new Error(`ps could not read the start of pid ${pid}.`)
  return start
}

/** A pid no process has now: that of a process that started and ended. Node itself is the process, on every platform. */
export async function endedPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' })
  await once(child, 'exit')
  if (child.pid === undefined) throw new Error('The ended process had no pid.')
  return child.pid
}

/** Every process the fakes started and recorded: app processes, runner apps and hung children. */
export async function startedProcesses(root: string): Promise<number[]> {
  const apps = Object.values(readApps(root)).flatMap((app) => (app.pid === undefined ? [] : [app.pid]))
  const runners = readJsonFile(join(root, 'processes.json'))
  const runnerPids = Array.isArray(runners) ? runners.flatMap((entry) => (isPlainObject(entry) && typeof entry['pid'] === 'number' ? [entry['pid']] : [])) : []
  return [...apps, ...runnerPids, ...(await hungProcesses(root))]
}

/** The children a hanging fake step started, each noted once it runs: a step hangs only from then on. */
export async function hungProcesses(root: string): Promise<number[]> {
  return (await readFile(join(root, 'hung.txt'), 'utf8').catch(() => '')).split('\n').filter((line) => /^\d+$/.test(line)).map(Number)
}

/** An owned fake process for a window's owner, listed by fake ps and usable in the fake window list. */
export async function fakeWindowProcess(fake: FakeTools, command: string): Promise<number> {
  const child = spawn('/bin/sleep', ['600'], { stdio: 'ignore' })
  await once(child, 'spawn')
  if (child.pid === undefined) throw new Error('The fake window owner started without a pid.')
  const listed = parse(s.array(s.object({ pid: s.number(), command: s.string(), udid: s.optional(s.string()), port: s.optional(s.number()) })), readJsonFile(join(fake.root, 'processes.json')) ?? [])
  if (!listed.ok) {
    child.kill('SIGTERM')
    throw new Error('The fake process list could not be read.')
  }
  // fakeTools ends only the processes this test wrote down; the owner is kept alive through both window readings.
  await writeFile(join(fake.root, 'processes.json'), JSON.stringify([...listed.value, { pid: child.pid, command }]))
  return child.pid
}

/**
 * A fake app bundle: a folder whose Info.plist is JSON, which the fake plutil reads.
 *
 * @example await fakeAppBundle(root, { platform: 'macos', name: 'FakeApp', bundleId: 'dev.retest.fake' })
 */
export async function fakeAppBundle(root: string, options: { readonly platform: 'ios-simulator' | 'macos'; readonly name: string; readonly bundleId: string }): Promise<string> {
  const app = join(root, `${options.name}.app`)
  const plistFolder = options.platform === 'macos' ? join(app, 'Contents') : app
  await mkdir(join(plistFolder, options.platform === 'macos' ? 'MacOS' : '.'), { recursive: true })
  const info = { CFBundleIdentifier: options.bundleId, CFBundleExecutable: options.name, CFBundleName: options.name, CFBundleShortVersionString: '2.1', CFBundleVersion: '42', CFBundleSupportedPlatforms: [options.platform === 'macos' ? 'MacOSX' : 'iPhoneSimulator'] }
  await writeFile(join(plistFolder, 'Info.plist'), JSON.stringify(info))
  return app
}

/** A fake source checkout at a commit, as the fake git reads it, with a licence file. */
export async function fakeCheckout(root: string, options: { readonly name: string; readonly head: string; readonly licenses: Readonly<Record<string, string>> }): Promise<string> {
  const folder = join(root, options.name)
  await mkdir(folder, { recursive: true })
  await writeFile(join(folder, '.fake-git.json'), JSON.stringify({ head: options.head }))
  for (const [path, text] of Object.entries(options.licenses)) {
    await mkdir(join(folder, path, '..'), { recursive: true })
    await writeFile(join(folder, path), text)
  }
  return folder
}

/**
 * A tool that never answers, and `ready`, which says whether a run of it got as far as saying so before its pipe closed.
 * `readyNow` waits for the same word holding the thread, as a stand-in host's reading must, a minute at most.
 */
export type WaitingTool = { readonly path: string; ready(): Promise<boolean>; readyNow(): boolean }

/**
 * Writes a tool that ignores SIGTERM, one shell and no process of its own, so only SIGKILL ends it. Each run says
 * through a named pipe once it has set its trap, since a signal that comes first ends it at once, and a loaded machine
 * can make the shell late to set it. It then waits on a second pipe nothing writes to, not in a program it starts: a
 * shell's child shows the shell's command line until its program starts, and Retest leaves a process read then alone
 * once its command line changes, so the child outlived every signal.
 */
export function stubbornTool(t: TestContext): Promise<WaitingTool> {
  return waitingTool(t, 'stubborn', (said, folder) => `#!/bin/sh\ntrap '' TERM\necho ready > ${said}\nread line < ${quoteShellArgument(join(folder, 'never'))}\n`)
}

/**
 * Writes a tool that never answers until SIGTERM ends it, one shell and no process of its own: each run says through a
 * named pipe once it is running, then waits on a second pipe nothing writes to. A tool still starting when a signal or
 * a reading's end comes is not yet the process Retest recorded, which a loaded machine can make it.
 */
export function silentTool(t: TestContext): Promise<WaitingTool> {
  return waitingTool(t, 'silent', (said, folder) => `#!/bin/sh\necho ready > ${said}\nread line < ${quoteShellArgument(join(folder, 'never'))}\n`)
}

/** A tool that starts a grandchild and waits on it, the grandchild's pid, and, for a gated tool, its gate. */
export type GrandchildTool = WaitingTool & { grandchild(): Promise<number>; open(): Promise<void> }

/**
 * Writes a tool that starts a grandchild and waits on it forever. The grandchild is a subshell that runs no program, so
 * from the moment it is forked its command line is the tool's and stays so: a reading taken at any time records the
 * process that stays. A shell's child that runs a program shows the shell's command line until the program starts,
 * and Retest leaves a process read then alone once its command line changes. Each run says through a named pipe once
 * the grandchild is started and its pid written. A `gated` tool starts its grandchild only once `open` is called.
 */
export async function grandchildTool(t: TestContext, options: { readonly gated?: boolean } = {}): Promise<GrandchildTool> {
  const gated = options.gated === true
  const tool = await waitingTool(t, 'grandchild', (said, folder) => [
    '#!/bin/sh',
    ...(gated ? [`read line < ${quoteShellArgument(join(folder, 'gate'))}`] : []),
    `(read line < ${quoteShellArgument(join(folder, 'never'))}) &`,
    `echo $! > ${quoteShellArgument(join(folder, 'grandchild'))}`,
    `echo ready > ${said}`,
    'wait',
    '',
  ].join('\n'), gated ? ['gate'] : [])
  const folder = dirname(tool.path)
  return {
    ...tool,
    grandchild: async () => Number.parseInt(await readFile(join(folder, 'grandchild'), 'utf8'), 10),
    open: async () => {
      if (!gated) throw new Error('The grandchild tool has no gate to open.')
      await writeFile(join(folder, 'gate'), 'open\n')
    },
  }
}

// A tool whose script says `ready` through the pipe `said` names, in a folder of its own with a pipe `never` beside it
// and the pipes `pipes` names. A reader still waiting on any of them after the test, as a run that never said or a
// process that outlived its test is, is let go.
async function waitingTool(t: TestContext, name: string, script: (said: string, folder: string) => string, pipes: readonly string[] = []): Promise<WaitingTool> {
  const folder = await mkdtemp(join(tmpdir(), `retest-native-${name}-`))
  const said = join(folder, 'said')
  const named = [said, ...['never', ...pipes].map((pipe) => join(folder, pipe))]
  for (const pipe of named) {
    const made = spawnSync('mkfifo', [pipe])
    if (made.status !== 0) throw new Error(`mkfifo could not make ${pipe}: ${made.stderr.toString()}`)
  }
  const path = join(folder, name)
  await writeFile(path, script(quoteShellArgument(said), folder))
  await chmod(path, 0o755)
  t.after(async () => {
    for (const pipe of named) {
      try {
        closeSync(openSync(pipe, constants.O_WRONLY | constants.O_NONBLOCK))
      } catch (error) {
        // No reader is waiting on the pipe.
        if (!(error instanceof Error && 'code' in error && error.code === 'ENXIO')) throw error
      }
    }
    await rm(folder, { recursive: true, force: true })
  })
  return {
    path,
    ready: async () => (await readFile(said, 'utf8')) === 'ready\n',
    // `cat` holds the pipe open for reading in a process of its own, so its bound ends a wait for a run that never says.
    readyNow: () => spawnSync('/bin/cat', [said], { encoding: 'utf8', timeout: 60_000 }).stdout === 'ready\n',
  }
}

/** Quotes one literal shell argument; fixture paths can contain spaces or apostrophes. */
function quoteShellArgument(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}
