import assert from 'node:assert/strict'
import { existsSync, readdirSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { openApp } from './browser-harness.ts'
import {
  assertSucceeded,
  compilers,
  exampleFile,
  installedRetest,
  installPacked,
  linkNodeTypes,
  onlyTest,
  repositoryRoot,
  resultOf,
  runProgram,
  runRetest,
  typecheck,
  packRetest,
} from './cli-harness.ts'

const packageName = '@rehearsal-labs/retest'

const consumerConfig = {
  compilerOptions: {
    target: 'es2024',
    lib: ['es2024'],
    module: 'nodenext',
    strict: true,
    noEmit: true,
    skipLibCheck: false,
    // Playwright's own declarations, which page.raw() names, need Node's, as a project retest init writes has (D146).
    types: ['node'],
  },
  include: ['tests'],
}

// Calling a value matcher on a locator must stay a compile error in the published declarations.
const misuse = `import { expect, test } from '${packageName}'

test('checks a locator like a value', async ({ page }) => {
  expect(page.getByTestId('saved-task')).toBe('Release checklist')
})
`

// The tar that lists the tarball. On Windows it is the system's own, which ends its lines with CRLF: a Git shell, as a CI
// step is, puts GNU tar first on PATH, and GNU tar reads the drive in a path such as D:\a as a remote host's name.
const tar = process.platform === 'win32' ? join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar'

describe('package smoke test', () => {
  let root = ''
  let consumer = ''
  let published: string[] = []

  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'retest-package-'))
    consumer = join(root, 'consumer')
    await mkdir(join(consumer, 'tests'), { recursive: true })
    const packed = await packRetest(root)
    const listing = await runProgram(tar, ['-tzf', packed.tarball], root)
    assertSucceeded(listing, 'tar -tzf')
    published = listing.stdout.split(/\r?\n/).filter((line) => line !== '').map((line) => line.replace(/^package\//, ''))

    await writeFile(join(consumer, 'package.json'), `${JSON.stringify({ name: 'retest-consumer', private: true, type: 'module' })}\n`)
    await installPacked(consumer, packed)
    await linkNodeTypes(consumer)
    await writeFile(join(consumer, 'tsconfig.json'), `${JSON.stringify(consumerConfig, null, 2)}\n`)
    await copyFile(join(repositoryRoot, exampleFile), join(consumer, 'tests/task.retest.ts'))
  })

  after(async () => {
    if (root !== '') await rm(root, { recursive: true, force: true })
  })

  test('the tarball holds built JavaScript, declarations, the media crate and notices, and no TypeScript source', () => {
    assert.ok(!consumer.startsWith(repositoryRoot), 'the consumer lives outside the repository')
    const outside = published.filter((path) => !path.startsWith('dist/'))
    assert.deepEqual(outside.sort(), [
      'LICENSE',
      'NOTICE',
      'README.md',
      'media/Cargo.lock',
      'media/Cargo.toml',
      'media/build.rs',
      'media/src/allocations.rs',
      'media/src/encoder.rs',
      'media/src/frame.rs',
      'media/src/jobs.rs',
      'media/src/ledger.rs',
      'media/src/live.rs',
      'media/src/main.rs',
      'media/src/place.rs',
      'media/src/process_ownership.rs',
      'media/src/protocol.rs',
      'media/src/queue.rs',
      'media/src/recording.rs',
      'media/src/replies.rs',
      'media/src/server.rs',
      'media/src/store.rs',
      'media/src/timeline.rs',
      'package.json',
      'skill/SKILL.md',
      'skill/references/fix.md',
      'skill/references/playwright.md',
      'skill/references/refused.md',
      'skill/references/rules.md',
      'skill/references/shape.md',
      'skill/references/write.md',
      'src/cli/install/media-notices.txt',
      'supervisor/Cargo.lock',
      'supervisor/Cargo.toml',
      'supervisor/NOTICES',
      'supervisor/build.rs',
      'supervisor/src/command.rs',
      'supervisor/src/jobs.rs',
      'supervisor/src/main.rs',
      'supervisor/src/reply.rs',
    ])
    assert.deepEqual(
      published.filter((path) => path.endsWith('.ts') && !path.endsWith('.d.ts')),
      [],
      'no TypeScript source is published',
    )
    for (const path of ['dist/index.js', 'dist/index.d.ts', 'dist/cli/main.js', 'dist/runner/child.js']) {
      assert.ok(published.includes(path), `${path} is published`)
    }
    // Retest's own browser drivers are gone: no code of theirs, no client of Chrome's debugging protocol, of WebDriver
    // BiDi or of WebKit's inspector, and no browser pins or licence texts of theirs. The Rust shipped is the media
    // crate, which records phone and Mac apps on macOS and Linux, and the Windows supervisor; neither holds a part
    // only a browser used, and no binary is shipped.
    assert.deepEqual(published.filter((path) => /^dist\/browser\/|\/(cdp|firefox|webkit)\//.test(path)), [], "no code of Retest's own browser drivers is published")
    assert.deepEqual(published.filter((path) => /windows/i.test(path) && path.startsWith('media/')), [], 'the media crate ships no Windows part')
    assert.deepEqual(published.filter((path) => !path.startsWith('dist/') && !/\.(rs|toml|lock|txt|json|md)$|^(LICENSE|NOTICE|supervisor\/NOTICES)$/.test(path)), [], 'no binary is published')
    for (const path of published.filter((file) => file.endsWith('.js'))) {
      const source = join(repositoryRoot, 'src', path.slice('dist/'.length).replace(/\.js$/, '.ts'))
      assert.ok(existsSync(source), `${path} is built from a source file that still exists`)
    }
  })

  test('installing it adds no other package', async () => {
    assert.deepEqual(readdirSync(join(consumer, 'node_modules/@rehearsal-labs')), ['retest'])
    // Retest's one dependency is playwright, at the release the driver is built against, and playwright's own is
    // playwright-core (D146); neither downloads a browser as it installs.
    // The harness links Node's types in beside them for the type check (linkNodeTypes); npm installed none of them.
    const installed = readdirSync(join(consumer, 'node_modules')).filter((name) => !name.startsWith('.') && name !== '@types')
    assert.deepEqual(installed, ['@rehearsal-labs', 'playwright', 'playwright-core'])
    const manifest: unknown = JSON.parse(await readFile(join(consumer, 'node_modules', packageName, 'package.json'), 'utf8'))
    assert.ok(typeof manifest === 'object' && manifest !== null)
    assert.deepEqual(Reflect.get(manifest, 'dependencies'), { playwright: '1.65.1' }, 'the package declares playwright alone, pinned')
    assert.equal(Object.hasOwn(manifest, 'optionalDependencies'), false, 'the package declares no optionalDependencies')
    // The AI SDK adapter's packages, and agent-device for phones driven through it, are peers a project installs only to
    // use them: each is optional, so installing Retest installs none of them, as the listing above shows.
    const peers: unknown = Reflect.get(manifest, 'peerDependencies')
    const meta: unknown = Reflect.get(manifest, 'peerDependenciesMeta')
    assert.ok(typeof peers === 'object' && peers !== null && typeof meta === 'object' && meta !== null)
    assert.deepEqual(Object.keys(peers).sort(), ['@ai-sdk/anthropic', '@ai-sdk/azure', '@ai-sdk/openai', 'agent-device', 'ai'])
    for (const name of Object.keys(peers)) assert.deepEqual(Reflect.get(meta, name), { optional: true }, `${name} is an optional peer`)
  })

  test('the installed retest prints the skill it ships, and init copies that skill into a project', async () => {
    const [retest, ...before] = installedRetest(consumer)
    const overview = await runProgram(retest, [...before, 'guide'], consumer)
    assertSucceeded(overview, 'retest guide')
    assert.match(overview.stdout, /^# Retest\n/)
    const fix = await runProgram(retest, [...before, 'guide', 'fix'], consumer)
    assertSucceeded(fix, 'retest guide fix')
    assert.equal(fix.stdout, await readFile(join(repositoryRoot, 'skill/references/fix.md'), 'utf8'))
    const project = join(root, 'fresh-project')
    await mkdir(project, { recursive: true })
    assertSucceeded(await runProgram(retest, [...before, 'init', '--yes', '--no-install'], project), 'retest init')
    const shipped = await readFile(join(repositoryRoot, 'skill/SKILL.md'), 'utf8')
    for (const folder of ['.agents/skills/retest', '.claude/skills/retest']) {
      assert.equal(await readFile(join(project, folder, 'SKILL.md'), 'utf8'), shipped, folder)
    }
  })

  for (const [name, compiler] of Object.entries(compilers)) {
    test(`a test importing ${packageName} by name typechecks with ${name} against the installed declarations`, async () => {
      assertSucceeded(await typecheck(compiler, consumer), `${name} on the example`)
      const misuseFolder = join(consumer, 'misuse')
      await mkdir(misuseFolder, { recursive: true })
      await writeFile(join(misuseFolder, 'value-matcher.ts'), misuse)
      await writeFile(join(misuseFolder, 'tsconfig.json'), `${JSON.stringify({ extends: '../tsconfig.json', include: ['.'] })}\n`)
      const failed = await typecheck(compiler, consumer, 'misuse/tsconfig.json')
      assert.notEqual(failed.code, 0, `${name} accepted a value matcher on a locator`)
      assert.match(failed.stdout, /toBe is for values\. Use toHaveText or toBeVisible on a locator\./)
    })
  }

  test('the installed retest runs the example against the working app and exits 0', async (t) => {
    const app = await openApp(t)
    const run = await runRetest(t, {
      files: ['tests/task.retest.ts'],
      baseUrl: app.url,
      cwd: consumer,
      command: installedRetest(consumer),
    })
    assert.equal(run.exit.code, 0, run.stderr)
    assert.equal(onlyTest(run).status, 'passed')
    assert.equal(resultOf(run).files[0]?.file, 'tests/task.retest.ts')
    assert.equal(app.submissions(), 1)
  })

  test('the installed retest fails the example against the broken app and exits 1', async (t) => {
    const app = await openApp(t, { mode: 'broken' })
    const run = await runRetest(t, {
      files: ['tests/task.retest.ts'],
      baseUrl: app.url,
      cwd: consumer,
      command: installedRetest(consumer),
    })
    assert.equal(run.exit.code, 1, run.stderr)
    const failed = onlyTest(run)
    assert.deepEqual([failed.status, failed.failure?.class], ['failed', 'check_failed'])
    assert.equal(failed.evidence.length, 1)
  })
})
