import { execFileSync } from 'node:child_process'
import { appendFile, mkdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, isAbsolute } from 'node:path'
import { buildFolder, buildPlatform, cacheFolders, pinnedBuilds } from '../../src/cli/install/builds.ts'
import { executorSources } from '../../src/cli/install/install-executor.ts'
import { nativePins } from '../../src/native/executors.ts'

// Checks that the simulator runtimes the native executors are pinned to are installed, and clones each executor's
// repository at its pinned commit into the folder a native run and `retest install` build it from. Then names, as
// GITHUB_OUTPUT lines, Retest's executor cache and a cache key made of the pinned build folders' names, which change
// with any pin: an executor's commit, the Xcode build, the SDK or the iOS runtime. `retest install webdriveragent mac2`
// builds the executors afterwards, or finds them restored from that cache.
//
//   node scripts/ci/prepare-native-integration.ts

// The first listing on a new machine starts the simulator service and mounts the runtimes, which takes longer than a
// test's own reading of the runtimes allows, so it is done here with time to spare.
function checkRuntimes(): void {
  const listed: unknown = JSON.parse(execFileSync('xcrun', ['simctl', 'list', 'runtimes', '-j'], { encoding: 'utf8', timeout: 300_000 }))
  const runtimes = typeof listed === 'object' && listed !== null && 'runtimes' in listed && Array.isArray(listed.runtimes) ? listed.runtimes : []
  for (const pinned of nativePins.toolchain.iosRuntimes) {
    const found = runtimes.some((runtime: unknown) => typeof runtime === 'object' && runtime !== null && 'version' in runtime && runtime.version === pinned.version && 'buildversion' in runtime && runtime.buildversion === pinned.build && 'isAvailable' in runtime && runtime.isAvailable === true)
    if (!found) throw new Error(`The iOS ${pinned.version} (${pinned.build}) simulator runtime the native executors are pinned to is not installed.`)
    process.stdout.write(`iOS ${pinned.version} (${pinned.build}) simulator runtime: installed.\n`)
  }
}

async function prepare(outputFile: string): Promise<void> {
  if (buildPlatform() !== 'mac-arm64') throw new Error('The native executors are built on macOS arm64 only.')
  checkRuntimes()
  const folders = cacheFolders(process.env)
  if (folders === undefined) throw new Error('HOME is not an absolute folder, so Retest has no cache folder.')
  const sources = executorSources(homedir())
  for (const pin of pinnedBuilds) {
    const source = sources[pin.engine]
    if (await stat(source).then(() => true, () => false)) {
      process.stdout.write(`${pin.title}: ${source} is there already, so retest install checks it against the pin.\n`)
      continue
    }
    await mkdir(source, { recursive: true })
    const git = (args: readonly string[]): void => void execFileSync('git', ['-C', source, ...args], { stdio: 'inherit', timeout: 300_000 })
    git(['init', '--quiet'])
    git(['fetch', '--quiet', '--depth', '1', pin.repository, pin.commit])
    git(['-c', 'advice.detachedHead=false', 'checkout', '--quiet', '--detach', pin.commit])
    process.stdout.write(`${pin.title}: cloned ${pin.repository} at ${pin.commit} into ${source}.\n`)
  }
  const key = ['retest-native-executors', ...pinnedBuilds.map((pin) => basename(buildFolder(folders, pin)))].join('-')
  const lines = `cache=${folders.executors}\nkey=${key}\n`
  if (/[\r\n]/.test(folders.executors)) throw new Error('The executor cache folder contains a line break.')
  await appendFile(outputFile, lines)
  process.stdout.write(lines)
}

const outputFile = process.env['GITHUB_OUTPUT']
if (process.argv.length !== 2 || outputFile === undefined || !isAbsolute(outputFile)) {
  process.stderr.write('Usage: node scripts/ci/prepare-native-integration.ts, with GITHUB_OUTPUT set.\n')
  process.exit(2)
}
try {
  await prepare(outputFile)
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
}
