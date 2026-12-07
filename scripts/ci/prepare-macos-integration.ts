import { execFileSync } from 'node:child_process'
import { appendFile } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { buildPlatform } from '../../src/cli/install/builds.ts'
import { findMediaTool } from '../../src/cli/install/media-tools.ts'

// Names the machine's ffmpeg and ffprobe, which the recording tests decode with, to the integration tests, as GITHUB_ENV
// lines. The workflow installs Electron and the browsers itself.
//
//   node scripts/ci/prepare-macos-integration.ts

async function prepare(environmentFile: string): Promise<void> {
  if (buildPlatform() !== 'mac-arm64') throw new Error('This setup requires macOS arm64.')
  const version = execFileSync('/usr/bin/sw_vers', ['-productVersion'], { encoding: 'utf8', timeout: 5000 }).trim()
  process.stdout.write(`Preparing integration prerequisites on macOS ${version} ${process.arch}\n`)
  const ffmpeg = await findMediaTool('ffmpeg', process.env)
  const ffprobe = await findMediaTool('ffprobe', process.env)
  if (ffmpeg === undefined || ffprobe === undefined) throw new Error('Install ffmpeg and ffprobe on PATH before this setup.')
  const environment: Record<string, string> = {
    RETEST_TEST_FFMPEG: ffmpeg,
    RETEST_FFMPEG: ffmpeg,
    RETEST_TEST_FFPROBE: ffprobe,
  }
  const lines = Object.entries(environment).map(([name, value]) => {
    if (/[\r\n]/.test(value)) throw new Error(`The CI path for ${name} contains a line break.`)
    return `${name}=${value}\n`
  }).join('')
  await appendFile(environmentFile, lines)
  process.stdout.write(lines)
}

const environmentFile = process.env['GITHUB_ENV']
if (process.argv.length !== 2 || environmentFile === undefined || !isAbsolute(environmentFile)) {
  process.stderr.write('Usage: node scripts/ci/prepare-macos-integration.ts, with GITHUB_ENV set.\n')
  process.exit(2)
}
try {
  await prepare(environmentFile)
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
}
