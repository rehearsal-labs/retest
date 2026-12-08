import type { BrowserName } from '../../config/types.ts'

/** What `init` asks: the app, where it answers, how to start it, and which browser runs the tests. */
export type InitAnswers = { app: string; url: string; start?: string; browser: BrowserName }

export const packageName = '@rehearsal-labs/retest'

export const exampleTestFile = 'tests/example.retest.ts'

/** The tsconfig `init` writes beside the tests. Retest reads its `paths` when it loads them, and `tsc` checks them with it. */
export const testTsconfigFile = 'tests/tsconfig.json'

/** The scripts `init` adds to package.json. The type check uses the tsconfig it writes. */
export const packageScripts: Readonly<Record<string, string>> = {
  'test:e2e': 'retest run',
  'typecheck:e2e': `tsc -p ${testTsconfigFile}`,
}

/**
 * The packages a project needs, with the range `init` adds each at, in the order they are named to a person. Retest's
 * range is the caret of the version that runs, or `latest` for a checkout's 0.0.0, which npm has never had. TypeScript
 * 7 is the newer of the two lines Retest's types are checked on, and has every option the tests' tsconfig sets, of
 * which `erasableSyntaxOnly` needs 5.8 or later. @types/node follows Node 24.12, the oldest Node Retest runs on and the
 * line the workflow `init` writes installs; a later line would describe APIs that Node 24 does not have.
 *
 * @example projectPackages('0.5.2') // { '@rehearsal-labs/retest': '^0.5.2', typescript: '^7.0.2', '@types/node': '^24.12.0' }
 */
export function projectPackages(version: string): Readonly<Record<string, string>> {
  return { [packageName]: version === '0.0.0' ? 'latest' : `^${version}`, typescript: '^7.0.2', '@types/node': '^24.12.0' }
}

const identifier = /^[A-Za-z_$][\w$]*$/

/**
 * `retest.config.ts` for one app on one browser, with the block that registers its types.
 *
 * @example configSource({ app: 'web', url: 'http://localhost:3000', browser: 'chrome' })
 */
export function configSource(answers: InitAnswers): string {
  const { app, url, start, browser } = answers
  const key = identifier.test(app) ? app : jsString(app)
  const settings = [
    `      baseUrl: ${jsString(url)},`,
    ...(start === undefined ? [] : [`      start: { command: ${jsString(start)}, ready: ${jsString(url)} },`]),
  ]
  const imports = [browser, 'defineConfig'].sort()
  const chromiumNote = browser === 'chromium' ? ["    // chromium() runs Playwright's Chromium, which npx retest install chromium installs, unless you add executablePath."] : []
  return [
    `import { ${imports.join(', ')} } from '${packageName}'`,
    '',
    'const config = defineConfig({',
    '  apps: {',
    ...chromiumNote,
    `    ${key}: ${browser}({`,
    ...settings,
    '    }),',
    '  },',
    '})',
    '',
    'export default config',
    '',
    '// Lets every test file see your app names, secrets, test ids and tags.',
    `declare module '${packageName}' {`,
    '  interface Register {',
    '    config: typeof config',
    '  }',
    '}',
    '',
  ].join('\n')
}

export const exampleTestSource: string = [
  `import { expect, test } from '${packageName}'`,
  '',
  "test('shows the home page', async ({ page }) => {",
  "  await page.goto('/')",
  "  await expect(page.getByRole('main')).toBeVisible()",
  '})',
  '',
].join('\n')

/**
 * The tests' tsconfig, whose options accept what Retest loads and refuse what it does not: ES modules, imports with or
 * without their extension or by the `.js` of a `.ts` file, enums, namespaces and parameter properties, and `import
 * type` for every type; no JSX and no `import x = require()`. Given the project's own tsconfig, as a path from the test
 * folder, it extends it, keeping its `paths` and strictness, and sets back what would let `tsc` pass what Retest
 * refuses, such as `jsx`.
 *
 * @example testTsconfigSource('../tsconfig.json') // '{\n  "extends": "../tsconfig.json", ...'
 */
export function testTsconfigSource(projectTsconfig?: string): string {
  const reset = projectTsconfig === undefined ? {} : { jsx: null, rootDir: null, composite: false }
  const compilerOptions = {
    target: 'es2024',
    module: 'esnext',
    moduleResolution: 'bundler',
    types: ['node'],
    strict: true,
    noEmit: true,
    allowImportingTsExtensions: true,
    verbatimModuleSyntax: true,
    erasableSyntaxOnly: false,
    noUncheckedIndexedAccess: true,
    skipLibCheck: true,
    ...reset,
  }
  // The project's own files and include list stay its own; this one checks the tests and the config.
  const files = projectTsconfig === undefined ? {} : { files: [] }
  const extended = projectTsconfig === undefined ? {} : { extends: projectTsconfig }
  return `${JSON.stringify({ ...extended, compilerOptions, ...files, include: ['../retest.config.ts', '**/*'] }, null, 2)}\n`
}

export const workflowFile = '.github/workflows/retest.yml'

/**
 * The command that installs, with the system libraries they need, the browsers targets run: Playwright's own build of
 * an engine, or Chrome or Edge, through `retest install`, which runs the installer of the Playwright release Retest
 * drives. Without a browser, Playwright's own builds of every engine.
 *
 * @example browserInstallCommand(['chrome', 'edge']) // 'npx retest install --with-deps chrome msedge'
 */
export function browserInstallCommand(browsers: readonly BrowserName[]): string {
  const named = browsers.length === 0 ? 'chromium firefox webkit' : browsers.map((browser) => (browser === 'edge' ? 'msedge' : browser)).join(' ')
  return `npx retest install --with-deps ${named}`
}

/**
 * The GitHub workflow `init` writes: it installs the packages and the browsers the config's targets run, or every engine
 * of Playwright's when `init` could not read them, then type-checks and runs the tests and keeps the runs.
 * The run is strict without a flag. The test step shows where the variables of the config's `env()` secrets go. On
 * Ubuntu 24.04, Chrome's sandbox starts only when an AppArmor profile names the browser, so a step loads one for each
 * of Playwright's Chromium programs, as Retest's own error prints it (docs/ci.md).
 */
export function workflowSource(browsers: readonly BrowserName[], secretVariables: readonly string[] = []): string {
  return [
    'name: Retest',
    'on: [pull_request]',
    'jobs:',
    '  e2e:',
    '    runs-on: ubuntu-latest',
    '    steps:',
    '      - uses: actions/checkout@v4',
    '      - uses: actions/setup-node@v4',
    "        with: { node-version: '^24.12' }",
    '      - run: npm ci',
    `      - run: ${browserInstallCommand(browsers)}`,
    ...(browsers.length === 0 || browsers.includes('chromium') ? appArmorStep : []),
    '      - run: npm run typecheck:e2e',
    '      - run: npm run test:e2e',
    ...workflowSecretLines(secretVariables),
    '      - uses: actions/upload-artifact@v4',
    '        if: always()',
    '        with: { name: retest-runs, path: .retest/runs }',
    '',
  ].join('\n')
}

function workflowSecretLines(secretVariables: readonly string[]): string[] {
  const comment = secretVariables.length === 0
    ? '        # Example: add each env() secret from the config here, from repository secrets:'
    : "        # Each env() secret in the config needs its variable here, from the repository's secrets:"
  const names = secretVariables.length === 0 ? ['APP_PASSWORD'] : secretVariables
  return [comment, '        # env:', ...names.map((name) => `        #   ${name}: \${{ secrets.${name} }}`)]
}

const appArmorStep = [
  "      # Ubuntu 24.04 starts Chrome's sandbox only when an AppArmor profile names the browser. This step loads one.",
  '      - run: |',
  '          for file in ~/.cache/ms-playwright/chromium-*/chrome-linux*/chrome ~/.cache/ms-playwright/chromium_headless_shell-*/chrome-headless-shell-linux*/chrome-headless-shell; do',
  '            [ -e "$file" ] || continue; profile="/etc/apparmor.d/$(echo "${file#/}" | tr / .)"',
  "            printf '%s\\n' 'abi <abi/4.0>,' 'include <tunables/global>' '' \"$file flags=(unconfined) {\" '  userns,' '}' | sudo tee \"$profile\" > /dev/null",
  '            sudo apparmor_parser -r "$profile"',
  '          done',
]

// Single quotes, as the rest of the file is written; JSON escaping covers every other character.
function jsString(text: string): string {
  const escaped = JSON.stringify(text).slice(1, -1).replaceAll('\\"', '"').replaceAll("'", "\\'")
  return `'${escaped}'`
}
