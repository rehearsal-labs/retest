import { appendFileSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { minimumRust } from '../../src/cli/install/media-pins.ts'

// Writes the Rust version macOS setup installs as a step output, for
// .github/actions/setup-macos-integration/action.yml. It is the oldest version the media crate supports, as CI checks
// the oldest Node.js `package.json` allows.
//
//   node scripts/ci/macos-cache-keys.ts    # with GITHUB_OUTPUT set

const output = process.env['GITHUB_OUTPUT']
if (output === undefined || !isAbsolute(output)) throw new Error('GITHUB_OUTPUT must name an absolute file.')
const line = `rust=${minimumRust}\n`
appendFileSync(output, line)
process.stdout.write(line)
