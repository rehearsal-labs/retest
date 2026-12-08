import { execFileSync } from 'node:child_process'
import { appendFile, mkdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, isAbsolute } from 'node:path'
import { buildFolder, buildPlatform, cacheFolders, pinnedBuilds } from '../../src/cli/install/builds.ts'
import { executorSources } from '../../src/cli/install/install-executor.ts'

// Clones each native executor's repository at its pinned commit into the folder a native run and `retest install`
// build it from, then names, as GITHUB_OUTPUT lines, Retest's executor cache and a cache key made of the pinned build
// folders' names, which change with any pin: an executor's commit, the Xcode build, the SDK or the iOS runtime.
// `retest install webdriveragent mac2` builds the executors afterwards, or finds them restored from that cache.
//
//   node scripts/ci/prepare-native-executors.ts

async function prepare(outputFile: string): Promise<void> {
  if (buildPlatform() !== 'mac-arm64') throw new Error('The native executors are built on macOS arm64 only.')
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
  process.stderr.write('Usage: node scripts/ci/prepare-native-executors.ts, with GITHUB_OUTPUT set.\n')
  process.exit(2)
}
try {
  await prepare(outputFile)
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
}
