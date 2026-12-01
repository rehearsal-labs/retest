import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { browserInstallCommand, workflowSource } from '../../src/cli/init/templates.ts'
import { fakeCli } from './cli-fixtures.ts'
import { temporaryFolder } from './reporters-fixtures.ts'

// Lane D5 (C-127): init offers Firefox and WebKit beside Chromium, Chrome and Edge, writes their target with a function
// of their own, and the workflow it writes installs the browser with retest install, which runs Playwright's installer.

async function init(project: string, args: string[]) {
  const fake = fakeCli({ cwd: project, runInstall: async () => ({ kind: 'exited', code: 0 }) })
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
      assert.match(readFileSync(join(project, '.github/workflows/retest.yml'), 'utf8'), new RegExp(`^      - run: npx retest install --with-deps ${browser}$`, 'm'))
      assert.ok(stdout.includes(`${browser}() runs Playwright's ${named}. Install it with npx retest install --with-deps ${browser}.`), stdout)
    })
  }
})

describe("the workflow's install step", () => {
  test("names each browser as Playwright's installer does, and every engine when no browser is known", () => {
    assert.equal(browserInstallCommand('chromium'), 'npx retest install --with-deps chromium')
    assert.equal(browserInstallCommand('chrome'), 'npx retest install --with-deps chrome')
    assert.equal(browserInstallCommand('edge'), 'npx retest install --with-deps msedge')
    assert.equal(browserInstallCommand(undefined), 'npx retest install --with-deps chromium firefox webkit')
    assert.match(workflowSource(undefined), /^ {6}- run: npx retest install --with-deps chromium firefox webkit\n {6}- run: npm run typecheck:e2e$/m)
  })
})
