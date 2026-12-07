import { existsSync } from 'node:fs'
import { appendFile } from 'node:fs/promises'
import { release, version } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { buildPlatform, environmentVariable } from '../../src/cli/install/builds.ts'
import { findMediaTool } from '../../src/cli/install/media-tools.ts'

// The Windows twin of prepare-macos-integration.ts: names the runner's Google Chrome and the machine's ffmpeg and
// ffprobe to the integration tests, as GITHUB_ENV lines. The workflow installs Electron and the browsers itself.
//
//   node scripts/ci/prepare-windows-integration.ts

async function prepare(environmentFile: string): Promise<void> {
  if (buildPlatform() !== 'win-x64') throw new Error('This setup requires Windows x64.')
  process.stdout.write(`Preparing integration prerequisites on ${version()} ${release()} ${process.arch}\n`)
  // The browser files run on the runner's own Google Chrome, as macOS runs them on the Chrome in /Applications. The
  // windows-2025 image installs Chrome machine-wide from Google's enterprise installer, under Program Files.
  const programs = environmentVariable(process.env, 'ProgramFiles', 'win32') ?? 'C:\\Program Files'
  const chrome = join(programs, 'Google', 'Chrome', 'Application', 'chrome.exe')
  if (!existsSync(chrome)) throw new Error(`No Google Chrome at ${chrome}, where the windows-2025 image installs it.`)
  const environment: Record<string, string> = {
    RETEST_TEST_BROWSER: chrome,
  }
  // Recordings use Playwright's own ffmpeg; the tests look at what they wrote with the runner's ffmpeg and ffprobe.
  const ffmpeg = await findMediaTool('ffmpeg', process.env)
  const ffprobe = await findMediaTool('ffprobe', process.env)
  if (ffmpeg === undefined || ffprobe === undefined) throw new Error('Install ffmpeg and ffprobe on PATH before this setup.')
  environment['RETEST_TEST_FFMPEG'] = ffmpeg
  environment['RETEST_TEST_FFPROBE'] = ffprobe
  const lines = Object.entries(environment).map(([name, value]) => {
    if (/[\r\n]/.test(value)) throw new Error(`The CI path for ${name} contains a line break.`)
    return `${name}=${value}\n`
  }).join('')
  await appendFile(environmentFile, lines)
  process.stdout.write(lines)
}

const environmentFile = process.env['GITHUB_ENV']
if (process.argv.length !== 2 || environmentFile === undefined || !isAbsolute(environmentFile)) {
  process.stderr.write('Usage: node scripts/ci/prepare-windows-integration.ts, with GITHUB_ENV set.\n')
  process.exit(2)
}
try {
  await prepare(environmentFile)
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
}
