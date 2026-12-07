import { buildPlatform } from '../../src/cli/install/builds.ts'

// Retest pins builds only for macOS arm64, Linux x64 and Windows x64. On any other machine, such as the Linux arm64 one
// CI also runs, the product refuses them by name before it reads a cache or starts anything, so a case that needs a pin
// is skipped by name there: its behaviour does not exist on that machine.

/**
 * The skip for a case that reads this machine's pins, or false where Retest pins builds.
 *
 * @example test('lists the pins', { skip: unpinnedBuilds }, () => {})
 */
export const unpinnedBuilds: string | false = buildPlatform() === undefined ? `unverified: Retest pins builds only for macOS arm64, Linux x64 and Windows x64, and this machine is ${process.platform} ${process.arch}` : false

