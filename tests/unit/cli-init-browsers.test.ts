import type { CliDependencies } from '../../src/cli/command.ts'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { browserInstallCommand, workflowSource } from '../../src/cli/init/templates.ts'
import { fakeCli } from './cli-fixtures.ts'
import { temporaryFolder } from './reporters-fixtures.ts'

// Lane D5 (C-127): init offers Firefox and WebKit beside Chromium, Chrome and Edge, writes their target with a function
// of their own, and the workflow it writes installs the browser through Playwright's installer.

const nothingInstalled: CliDependencies['resolveExecutable'] = (target) => ({ ok: false, failure: { class: 'setup_failed', message: `${target.browser} is not installed.` }, tried: [] })

async function init(project: string, args: string[]) {
  const fake = fakeCli({ cwd: project, resolveExecutable: nothingInstalled, runInstall: async () => ({ kind: 'exited', code: 0 }) })
  const code = await fake.cli(['init', ...args])
  return { code, stdout: fake.stdout.text }
}

describe('init with Firefox or WebKit', () => {
  for (const [browser, named] of [['firefox', 'Firefox'], ['webkit', 'WebKit']] as const) {
    test(`--browser ${browser} writes a ${browser}() target, a workflow that installs it, and says how to install it here`, async () => {
      const project = temporaryFolder()
      const { code, stdout } = await init(project, ['--yes', '--no-install', '--browser', browser, '--ci', 'github'])
      assert.equal(code, 0)
      const config = readFileSync(join(project, 'retest.config.ts'), 'utf8')
      assert.match(config, new RegExp(`^import \\{ defineConfig, ${browser} \\} from '@rehearsal-labs/retest'$`, 'm'))
      assert.match(config, new RegExp(`^    web: ${browser}\\(\\{$`, 'm'))
      assert.match(readFileSync(join(project, '.github/workflows/retest.yml'), 'utf8'), new RegExp(`^      - run: npx playwright@1\\.65\\.1 install --with-deps ${browser}$`, 'm'))
      assert.ok(stdout.includes(`${browser}() runs Playwright's ${named} on the Playwright driver. Install it with npx playwright@1.65.1 install --with-deps ${browser}, and set RETEST_DRIVER=playwright.`), stdout)
    })
  }
})

describe("the workflow's install step", () => {
  test("names each browser as Playwright's installer does, and every engine when no browser is known", () => {
    assert.equal(browserInstallCommand('chromium'), 'npx playwright@1.65.1 install --with-deps chromium')
    assert.equal(browserInstallCommand('chrome'), 'npx playwright@1.65.1 install --with-deps chrome')
    assert.equal(browserInstallCommand('edge'), 'npx playwright@1.65.1 install --with-deps msedge')
    assert.equal(browserInstallCommand(undefined), 'npx playwright@1.65.1 install --with-deps')
    assert.match(workflowSource(undefined), /^ {6}- run: npx playwright@1\.65\.1 install --with-deps\n {6}- run: npm run typecheck:e2e$/m)
  })
})
