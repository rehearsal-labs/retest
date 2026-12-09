import { existsSync, readdirSync } from 'node:fs'
import { appendFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { chromium } from 'playwright'

// Names, for the tests of a CI shard, the programs of Playwright's Chromium that `retest install --headed chromium`
// installed: the Chromium itself, which is the shard's second Chromium build beside the test browser, and its headless
// shell of the same release, which a headless chromium() target runs and the parity test compares with Chromium. Run it
// once `retest install --headed chromium` has run, with GITHUB_ENV set.
//
//   node scripts/ci/playwright-paths.ts

// The names Playwright's builds give the headless shell's program on Linux, macOS and Windows.
const shellNames: ReadonlySet<string> = new Set(['chrome-headless-shell', 'chrome-headless-shell.exe', 'headless_shell', 'headless_shell.exe'])

// Playwright keeps each build in a folder named after it and its revision, such as chromium-1200 beside
// chromium_headless_shell-1200; the shell's program sits a folder or two inside its own.
function headlessShellOf(chromiumProgram: string): string {
  let folder = dirname(chromiumProgram)
  while (!/^chromium-\d+$/.test(basename(folder))) {
    const parent = dirname(folder)
    if (parent === folder) throw new Error(`${chromiumProgram} is not inside a chromium-<revision> folder of Playwright's.`)
    folder = parent
  }
  const revision = basename(folder).slice('chromium-'.length)
  const shellFolder = join(dirname(folder), `chromium_headless_shell-${revision}`)
  const found = findProgram(shellFolder, 3)
  if (found === undefined) throw new Error(`No headless shell of Playwright's in ${shellFolder}. Run retest install --headed chromium first.`)
  return found
}

function findProgram(folder: string, depth: number): string | undefined {
  if (depth < 0 || !existsSync(folder)) return undefined
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    const path = join(folder, entry.name)
    if (entry.isFile() && shellNames.has(entry.name)) return path
    if (entry.isDirectory()) {
      const inner = findProgram(path, depth - 1)
      if (inner !== undefined) return inner
    }
  }
  return undefined
}

const environmentFile = process.env['GITHUB_ENV']
if (environmentFile === undefined || !isAbsolute(environmentFile)) {
  process.stderr.write('Usage: node scripts/ci/playwright-paths.ts, with GITHUB_ENV set.\n')
  process.exit(2)
}
try {
  const program = chromium.executablePath()
  if (!existsSync(program)) throw new Error(`No Chromium of Playwright's at ${program}. Run retest install --headed chromium first.`)
  const environment: Record<string, string> = {
    RETEST_TEST_SECOND_BROWSER: program,
    RETEST_TEST_PLAYWRIGHT_CHROMIUM: program,
    RETEST_TEST_HEADLESS_SHELL: headlessShellOf(program),
  }
  const lines = Object.entries(environment).map(([name, value]) => {
    if (/[\r\n]/.test(value)) throw new Error(`The CI path for ${name} contains a line break.`)
    return `${name}=${value}\n`
  }).join('')
  await appendFile(environmentFile, lines)
  process.stdout.write(lines)
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exit(1)
}
