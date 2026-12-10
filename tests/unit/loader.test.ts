import type { ResolveFnOutput, ResolveHookContext } from 'node:module'
import type { NodeFacts } from '../../src/cli/doctor/checks.ts'
import type { ProjectPaths, TsconfigRead } from '../../src/loader/tsconfig.ts'
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { describe, test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { runChecks } from '../../src/cli/doctor/checks.ts'
import { chromium } from '../../src/config/define.ts'
import { LaunchError } from '../../src/driver/contract.ts'
import { meetsMinimum, minimumNodeVersion, probeTransformer, testProcessFlags } from '../../src/loader/node.ts'
import { elidePlaywrightTypeImports } from '../../src/loader/project.ts'
import { matchAlias, projectResolver } from '../../src/loader/resolve.ts'
import { parseJsonWithComments, readTsconfig } from '../../src/loader/tsconfig.ts'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import { unixOnly } from '../support/platform-skip.ts'
import { tempFolder } from '../support/temp-folder.ts'
import { loadedConfig } from './cli-fixtures.ts'

describe('loader node checks', () => {
  const config = loadedConfig('/work', { apps: { web: chromium({ executablePath: '/fake/chromium' }) } })
  const missing = 'No browser at /fake/chromium. Pass the path to a Chromium or Chrome executable.'

  async function doctorChecks(node: NodeFacts) {
    const checks = await runChecks(config, {
      dependencies: {
        launchBrowser: () => Promise.reject(new LaunchError(missing)),
        probeReady: () => assert.fail('the app has no address to ask'),
        startAppServer: () => assert.fail('the app has no server'),
        env: { NODE_OPTIONS: '--max-old-space-size=4096' },
        signal: new AbortController().signal,
      },
      timeouts: defaultTimeouts,
      logFolder: '/tmp/retest-doctor-unused',
      node,
    })
    const last = checks.at(-1)
    assert.deepEqual([last?.group, last?.subject, last?.ok, last?.text], ['web', 'chromium()', false, missing], 'the target is checked after Node')
    return checks.slice(0, -1)
  }

  describe('the Node a run needs', () => {
    test('the minimum is the engines field of the package.json, written major.minor.patch', () => {
      const manifest: unknown = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))
      assert.ok(typeof manifest === 'object' && manifest !== null && 'engines' in manifest)
      assert.deepEqual(manifest.engines, { node: '>=24.12' })
      assert.equal(minimumNodeVersion, '24.12.0')
    })

    test('a version meets the minimum when no part of it is lower, read part by part as numbers', () => {
      const table: [string, boolean][] = [
        ['24.12.0', true],
        ['24.12.3', true],
        ['24.13.0', true],
        ['25.0.0', true],
        ['24.11.9', false],
        ['24.2.0', false],
        ['22.20.0', false],
      ]
      for (const [version, meets] of table) assert.equal(meetsMinimum(version, '24.12.0'), meets, version)
    })

    test('test file processes run with source maps and no other flag: no transform flag, and no warning hidden from test code', () => {
      assert.deepEqual(testProcessFlags, ['--enable-source-maps'])
    })

    test('TypeScript loads on this Node as a test file loads it, and a Node that cannot load it says why', () => {
      assert.equal(probeTransformer(process.env), undefined)
      assert.equal(probeTransformer({ ...process.env, NODE_OPTIONS: '--no-such-flag' }), `${process.execPath}: --no-such-flag is not allowed in NODE_OPTIONS`)
      assert.equal(probeTransformer({ ...process.env, NODE_OPTIONS: '--no-experimental-strip-types' }), 'Error: Node starts with TypeScript turned off, so it cannot load a .ts file.')
    })
  })

  describe('doctor checks Node', () => {
    test('a Node that meets the minimum and starts the transformer adds no line', async () => {
      const asked: unknown[] = []
      const checks = await doctorChecks({ version: '24.12.0', probeTransformer: (env) => void asked.push(env) })
      assert.deepEqual(checks, [])
      assert.deepEqual(asked, [{ NODE_OPTIONS: '--max-old-space-size=4096' }], 'the transformer is started in the environment a run gives')
    })

    test('an older Node fails with the minimum and how to fix it, and the transformer is not asked', async () => {
      const checks = await doctorChecks({ version: '24.11.1', probeTransformer: () => assert.fail('not asked') })
      assert.deepEqual(checks, [
        { group: 'node', subject: 'v24.11.1', ok: false, text: 'Retest needs Node 24.12.0 or later.', fix: 'Install Node 24.12.0 or later, then run npx retest doctor again.' },
      ])
    })

    test('a Node that cannot load TypeScript as a test file does fails with what Node said and where to look', async () => {
      const checks = await doctorChecks({ version: '24.12.0', probeTransformer: () => 'Error: Node starts with TypeScript turned off, so it cannot load a .ts file.' })
      assert.deepEqual(checks, [
        {
          group: 'node',
          subject: 'TypeScript',
          ok: false,
          text: "Node could not load TypeScript as a test file's process loads it: Error: Node starts with TypeScript turned off, so it cannot load a .ts file.",
          fix: "Test files load with Node's own TypeScript transformer. Remove what turns it off, such as --no-experimental-strip-types in NODE_OPTIONS.",
        },
      ])
    })
  })
})

describe('loader module resolution', () => {
  const own = 'file:///opt/retest/dist/loader/project.js'
  const ownFolderUrl = 'file:///opt/retest/dist/'
  const work = resolve('/work')
  const at = (path: string): string => join(work, ...path.split('/'))
  const url = (path: string): string => pathToFileURL(at(path)).href
  const resolvedFolder = `${pathToFileURL(resolve('/resolved')).href}/`
  const paths: ProjectPaths = {
    file: at('tsconfig.json'),
    folder: work,
    aliases: [
      { pattern: '@support/*', targets: [at('support/*'), at('generated/*')] },
      { pattern: '@support/models/*', targets: [at('models/*')] },
      { pattern: 'config', targets: [at('config/index.ts')] },
      { pattern: '*', targets: [at('types/*')] },
    ],
  }

  function tsconfigFor(folder: string): TsconfigRead | undefined {
    return folder === work || folder.startsWith(`${work}${sep}`) ? { ok: true, paths } : undefined
  }

  function from(parentURL: string | undefined): ResolveHookContext {
    return { conditions: ['node', 'import'], importAttributes: {}, parentURL }
  }

  function resolving(known: readonly string[], parentUrl?: string) {
    const asked: string[] = []
    const next = (specifier: string): ResolveFnOutput => {
      asked.push(specifier)
      if (known.includes(specifier)) {
        const found = parentUrl === undefined ? `${resolvedFolder}${specifier}` : new URL(specifier, parentUrl).href
        return { url: specifier.startsWith('file:') ? specifier : found }
      }
      throw Object.assign(new Error(`Cannot find module ${specifier}`), { code: 'ERR_MODULE_NOT_FOUND' })
    }
    return { asked, next }
  }

  describe('matchAlias', () => {
    test('an exact pattern wins, then the wildcard pattern with the longest part before its star', () => {
      assert.deepEqual(matchAlias(paths.aliases, 'config'), { pattern: 'config', paths: [at('config/index.ts')] })
      assert.deepEqual(matchAlias(paths.aliases, '@support/models/task'), { pattern: '@support/models/*', paths: [at('models/task')] })
      assert.deepEqual(matchAlias(paths.aliases, '@support/task-page'), { pattern: '@support/*', paths: [at('support/task-page'), at('generated/task-page')] })
      assert.deepEqual(matchAlias(paths.aliases, 'left-pad'), { pattern: '*', paths: [at('types/left-pad')] })
      assert.equal(matchAlias(paths.aliases.slice(0, 3), 'left-pad'), undefined)
    })

    test('a pattern with text after its star matches only imports that end with it', () => {
      const aliases = [{ pattern: '#data/*.json', targets: ['/work/data/*.json'] }]
      assert.deepEqual(matchAlias(aliases, '#data/users.json'), { pattern: '#data/*.json', paths: ['/work/data/users.json'] })
      assert.equal(matchAlias(aliases, '#data/users'), undefined)
    })
  })

  describe('projectResolver', () => {
    const hook = projectResolver({ ownUrl: own, ownFolderUrl, tsconfigFor })
    const fromTestFile = from(url('tests/tasks.retest.ts'))

    test("an alias resolves to its first target that is a file, trying each target's extensions and index", () => {
      const first = resolving([url('support/task-page.ts')])
      assert.equal(hook('@support/task-page', fromTestFile, first.next).url, url('support/task-page.ts'))
      assert.deepEqual(first.asked, [url('support/task-page'), url('support/task-page.ts')])
      const second = resolving([url('generated/client/index.ts')])
      assert.equal(hook('@support/client', fromTestFile, second.next).url, url('generated/client/index.ts'))
      assert.equal(second.asked.at(-1), url('generated/client/index.ts'))
    })

    test('an alias none of whose targets is a file resolves as Node resolves the import, such as a package of that name', () => {
      const packaged = resolving(['@support/sdk'])
      assert.equal(hook('@support/sdk', fromTestFile, packaged.next).url, `${resolvedFolder}@support/sdk`)
      assert.equal(packaged.asked.at(-1), '@support/sdk')
      const nowhere = resolving([])
      assert.throws(
        () => hook('@support/nowhere', fromTestFile, nowhere.next),
        (error: unknown) =>
          error instanceof Error &&
          'code' in error &&
          error.code === 'ERR_MODULE_NOT_FOUND' &&
          error.message === `Cannot find @support/nowhere imported from ${at('tests/tasks.retest.ts')}. @support/* in the paths of ${at('tsconfig.json')} maps it to ${at('support/nowhere')}, ${at('generated/nowhere')}, and none of them is a file.`,
      )
    })

    test('an import of a .js file resolves to the .ts source beside it when there is one, as tsc reads it, and to the .js otherwise', () => {
      const both = resolving(['./labels.ts', './labels.js'])
      assert.equal(hook('./labels.js', fromTestFile, both.next).url, `${resolvedFolder}./labels.ts`)
      assert.deepEqual(both.asked, ['./labels.ts'], 'the .ts wins over a .js beside it')
      const javascript = resolving(['./legacy.js'])
      assert.equal(hook('./legacy.js', fromTestFile, javascript.next).url, `${resolvedFolder}./legacy.js`)
      assert.deepEqual(javascript.asked, ['./legacy.ts', './legacy.tsx', './legacy.js'])
      const mjs = resolving(['../lib/clock.mts', '../lib/clock.mjs'])
      assert.equal(hook('../lib/clock.mjs', fromTestFile, mjs.next).url, `${resolvedFolder}../lib/clock.mts`)
      assert.deepEqual(mjs.asked, ['../lib/clock.mts'])
    })

    test('. and .. are relative imports of a folder, resolved to its index, and never matched against an alias', () => {
      const parent = resolving(['../index.ts'])
      assert.equal(hook('..', fromTestFile, parent.next).url, `${resolvedFolder}../index.ts`)
      assert.deepEqual(parent.asked, ['..', '../index.ts'], 'the * alias is never tried')
      const here = resolving(['./index.js'])
      assert.equal(hook('.', fromTestFile, here.next).url, `${resolvedFolder}./index.js`)
      assert.deepEqual(here.asked, ['.', './index.ts', './index.tsx', './index.js'])
    })

    test('a folder import resolves to its index, after a file of the same name, as tsc reads it', () => {
      const slash = resolving(['./pages/index.ts'])
      assert.equal(hook('./pages/', fromTestFile, slash.next).url, `${resolvedFolder}./pages/index.ts`)
      assert.deepEqual(slash.asked, ['./pages/', './pages/index.ts'])
      const file = resolving(['./pages.ts', './pages/index.ts'])
      assert.equal(hook('./pages', fromTestFile, file.next).url, `${resolvedFolder}./pages.ts`)
    })

    test('an import that cannot be found from a file a tsconfig governs names that tsconfig', () => {
      assert.throws(() => hook('./nowhere', fromTestFile, resolving([]).next), {
        message: `Cannot find module ./nowhere. Imports from that file follow ${at('tsconfig.json')}.`,
        code: 'ERR_MODULE_NOT_FOUND',
      })
      assert.throws(() => hook('left-pad', fromTestFile, resolving([]).next), {
        message: `Cannot find left-pad imported from ${at('tests/tasks.retest.ts')}. * in the paths of ${at('tsconfig.json')} maps it to ${at('types/left-pad')}, and none of them is a file.`,
      })
      const noAlias = projectResolver({ ownUrl: own, ownFolderUrl, tsconfigFor: () => ({ ok: true, paths: { ...paths, aliases: [] } }) })
      assert.throws(() => noAlias('left-pad', fromTestFile, resolving([]).next), { message: `Cannot find module left-pad. Imports from that file follow ${at('tsconfig.json')}.` })
    })

    test('a tsconfig that cannot be read fails each import from the files it governs, with its own message', () => {
      const unreadable = projectResolver({ ownUrl: own, ownFolderUrl, tsconfigFor: () => ({ ok: false, failure: { class: 'usage', message: `${at('tsconfig.json')} is not valid JSON: Unexpected end of JSON input` } }) })
      assert.throws(() => unreadable('./helper.ts', fromTestFile, resolving(['./helper.ts']).next), { message: `${at('tsconfig.json')} is not valid JSON: Unexpected end of JSON input` })
    })

    test('imports from node_modules, from Retest itself and from outside the tsconfig folder keep Node resolution', () => {
      for (const parent of [url('node_modules/sdk/index.js'), 'file:///opt/retest/dist/runner/child.js', undefined]) {
        const untouched = resolving([])
        assert.throws(() => hook('./helper', from(parent), untouched.next), /Cannot find module \.\/helper$/)
        assert.throws(() => hook('@support/task-page', from(parent), untouched.next), /Cannot find module @support\/task-page$/)
        assert.deepEqual(untouched.asked, ['./helper', '@support/task-page'], `${parent ?? 'no parent'} resolves as Node resolves`)
      }
      const outside = resolving(['@support/task-page'])
      assert.equal(hook('@support/task-page', from(pathToFileURL(resolve('/elsewhere/a.ts')).href), outside.next).url, `${resolvedFolder}@support/task-page`)
      assert.deepEqual(outside.asked, ['@support/task-page'], 'the aliases apply in the tsconfig folder only')
    })

    test('without paths, a bare import resolves as Node resolves it, once', () => {
      const plain = projectResolver({ ownUrl: own, ownFolderUrl })
      const bare = resolving(['retest'])
      plain('retest', fromTestFile, bare.next)
      assert.deepEqual(bare.asked, ['retest'])
    })

    test('a relative import without an extension that names a JSX file fails saying so', () => {
      const root = realpathSync(tempFolder('jsx-'))
      mkdirSync(join(root, 'tests'))
      writeFileSync(join(root, 'view.tsx'), 'export const view = <p />\n')
      const parent = pathToFileURL(join(root, 'tests/a.retest.ts')).href
      const named = projectResolver({ ownUrl: own, ownFolderUrl, rootFolder: root })
      assert.throws(() => named('../view', from(parent), resolving(['../view.tsx'], parent).next), { message: '../view names view.tsx, a .tsx file. Retest does not load JSX.', code: 'ERR_MODULE_NOT_FOUND' })
      const unnamed = projectResolver({ ownUrl: own, ownFolderUrl })
      assert.throws(() => unnamed('../view', from(parent), resolving(['../view.tsx'], parent).next), { message: `../view names ${join(root, 'view.tsx')}, a .tsx file. Retest does not load JSX.` })
    })

    test('a TSX source is refused before its JavaScript sibling, for written and extensionless imports', () => {
      const named = projectResolver({ ownUrl: own, ownFolderUrl, rootFolder: work })
      for (const specifier of ['../view.js', '../view']) {
        const files = resolving(['../view.tsx', '../view.js'], fromTestFile.parentURL)
        assert.throws(() => named(specifier, fromTestFile, files.next), {
          message: `${specifier} names view.tsx, a .tsx file. Retest does not load JSX.`,
          code: 'ERR_MODULE_NOT_FOUND',
        })
        assert.equal(files.asked.includes('../view.js'), false, 'the compiled sibling is never chosen')
      }
      const supported = resolving(['../view.ts', '../view.tsx', '../view.js'], fromTestFile.parentURL)
      assert.equal(named('../view.js', fromTestFile, supported.next).url, url('view.ts'))
      assert.deepEqual(supported.asked, ['../view.ts'], 'a supported TypeScript source still wins')
    })

    test('an alias never skips a TSX source for JavaScript, a later target or a package', () => {
      const files = resolving([url('support/view.tsx'), url('support/view.js'), url('generated/view.js'), '@support/view'])
      assert.throws(() => hook('@support/view', fromTestFile, files.next), {
        message: `@support/view names ${at('support/view.tsx')}, a .tsx file. Retest does not load JSX. Imports from that file follow ${at('tsconfig.json')}.`,
        code: 'ERR_MODULE_NOT_FOUND',
      })
      assert.deepEqual(files.asked, [url('support/view'), url('support/view.ts'), url('support/view.tsx')])
    })

    test('a folder index written in JSX is refused before a JavaScript index', () => {
      const named = projectResolver({ ownUrl: own, ownFolderUrl, rootFolder: work })
      for (const specifier of ['../views', '../views/']) {
        const files = resolving(['../views/index.tsx', '../views/index.js'], fromTestFile.parentURL)
        assert.throws(() => named(specifier, fromTestFile, files.next), {
          message: `${specifier} names views/index.tsx, a .tsx file. Retest does not load JSX.`,
          code: 'ERR_MODULE_NOT_FOUND',
        })
        assert.equal(files.asked.includes('../views/index.js'), false)
      }
      const jsx = resolving(['../views/index.jsx'], fromTestFile.parentURL)
      assert.throws(() => named('../views/', fromTestFile, jsx.next), /a \.jsx file\. Retest does not load JSX\./)
    })

    test('a candidate that fails for a reason other than a missing file never falls back to JavaScript', () => {
      const problem = Object.assign(new Error('The package configuration is unreadable.'), { code: 'ERR_INVALID_PACKAGE_CONFIG' })
      const files = resolving(['../view.js'])
      const next = (specifier: string): ResolveFnOutput => {
        if (specifier === '../view.ts') throw problem
        return files.next(specifier)
      }
      assert.throws(() => hook('../view', fromTestFile, next), (error: unknown) => error === problem)
      assert.equal(files.asked.includes('../view.js'), false)
    })
  })
})

describe('loader tsconfig', () => {
  function escape(text: string): string {
    return text.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&')
  }

  function project(files: Readonly<Record<string, string>>): string {
    const root = realpathSync(tempFolder('tsconfig-'))
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true })
      writeFileSync(join(root, path), text)
    }
    return root
  }

  function findTsconfig(folder: string): string | undefined {
    for (let current = resolve(folder); ; current = dirname(current)) {
      const candidate = join(current, 'tsconfig.json')
      if (statSync(candidate, { throwIfNoEntry: false })?.isFile() === true) return candidate
      if (dirname(current) === current) return undefined
    }
  }

  function aliasesOf(folder: string) {
    const found = findTsconfig(folder)
    assert.ok(found !== undefined, `a tsconfig.json is at or above ${folder}`)
    const read = readTsconfig(found)
    assert.ok(read.ok, read.ok ? '' : read.failure.message)
    return read.paths
  }

  function failureOf(folder: string) {
    const found = findTsconfig(folder)
    assert.ok(found !== undefined, `a tsconfig.json is at or above ${folder}`)
    const read = readTsconfig(found)
    assert.ok(!read.ok, 'the tsconfig is refused')
    assert.equal(read.failure.class, 'usage')
    return read.failure.message
  }

  describe('parseJsonWithComments', () => {
    test('reads line and block comments and trailing commas as spaces, and leaves comment markers inside strings alone', () => {
      const text = '{\n  // a line comment\n  "url": "http://x//y", /* a block\n comment */ "glob": "a/*/b",\n  "list": [1, 2,],\n}\n'
      assert.deepEqual(parseJsonWithComments(text), { url: 'http://x//y', glob: 'a/*/b', list: [1, 2] })
      assert.deepEqual(parseJsonWithComments('\ufeff{ "a": "quote \\" // still text" }'), { a: 'quote " // still text' })
    })

    test('keeps positions, so an error names the place in the file', () => {
      assert.throws(() => parseJsonWithComments('{\n  // note\n  "a": 1\n  "b": 2\n}'), /line 4 column 3/)
    })
  })

  describe('readTsconfig', () => {
    test('resolves paths against baseUrl, keeping each pattern and its targets in order', () => {
      const root = project({ 'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: './src', paths: { '@app/*': ['app/*', 'fallback/*'], config: ['config/index.ts'] } } }) })
      assert.deepEqual(aliasesOf(root), {
        file: join(root, 'tsconfig.json'),
        folder: root,
        aliases: [
          { pattern: '@app/*', targets: [join(root, 'src/app/*'), join(root, 'src/fallback/*')] },
          { pattern: 'config', targets: [join(root, 'src/config/index.ts')] },
        ],
      })
    })

    test('without baseUrl, paths are read from the folder of the file that declares them', () => {
      const root = project({
        'tsconfig.json': JSON.stringify({ extends: './configs/base.json' }),
        'configs/base.json': JSON.stringify({ compilerOptions: { paths: { '@support/*': ['../support/*'] } } }),
      })
      assert.deepEqual(aliasesOf(root).aliases, [{ pattern: '@support/*', targets: [join(root, 'support/*')] }])
    })

    test('a baseUrl from an extended file applies to paths the extending file declares, from the folder that set it', () => {
      const root = project({
        'tsconfig.json': '{\n  // comments are allowed\n  "extends": "./configs/base",\n  "compilerOptions": { "paths": { "@t/*": ["tests/*"], }, },\n}\n',
        'configs/base.json': JSON.stringify({ compilerOptions: { baseUrl: '..', paths: { '@gone/*': ['gone/*'] } } }),
      })
      assert.deepEqual(aliasesOf(root).aliases, [{ pattern: '@t/*', targets: [join(root, 'tests/*')] }], 'the own paths replace the extended ones')
    })

    test('a list of extended files applies in order, the later winning, and null clears an extended setting', () => {
      const root = project({
        'tsconfig.json': JSON.stringify({ extends: ['./one.json', './two.json'], compilerOptions: { baseUrl: null } }),
        'one.json': JSON.stringify({ compilerOptions: { paths: { '@one/*': ['one/*'] } } }),
        'two.json': JSON.stringify({ compilerOptions: { baseUrl: 'lib', paths: { '@two/*': ['two/*'] } } }),
      })
      assert.deepEqual(aliasesOf(root).aliases, [{ pattern: '@two/*', targets: [join(root, 'two/*')] }])
    })

    test('extends names a package by its tsconfig, found from the extending file', () => {
      const root = project({
        'tsconfig.json': JSON.stringify({ extends: '@acme/tsconfig' }),
        'node_modules/@acme/tsconfig/package.json': JSON.stringify({ name: '@acme/tsconfig' }),
        'node_modules/@acme/tsconfig/tsconfig.json': JSON.stringify({ compilerOptions: { paths: { '~/*': ['${configDir}/src/*'] } } }),
      })
      assert.deepEqual(aliasesOf(root).aliases, [{ pattern: '~/*', targets: [join(root, 'src/*')] }], '${configDir} is the folder of the tsconfig that was read')
    })

    test('a tsconfig without paths has no aliases, and one that is empty or holds only comments reads as {}, as tsc reads it', () => {
      const root = project({ 'tsconfig.json': '{ "compilerOptions": { "strict": true } }' })
      assert.deepEqual(aliasesOf(root).aliases, [])
      assert.deepEqual(aliasesOf(project({ 'tsconfig.json': '' })).aliases, [])
      assert.deepEqual(aliasesOf(project({ 'tsconfig.json': '\n  // nothing set yet\n  /* or here */\n' })).aliases, [])
      const extending = project({ 'tsconfig.json': JSON.stringify({ extends: './empty.json', compilerOptions: { paths: { '@a/*': ['./a/*'] } } }), 'empty.json': '' })
      assert.deepEqual(aliasesOf(extending).aliases, [{ pattern: '@a/*', targets: [join(extending, 'a/*')] }])
    })

    test('extends names a package whose package.json gives its tsconfig in a tsconfig field, as tsc resolves it', () => {
      const root = project({
        'tsconfig.json': JSON.stringify({ extends: '@acme/base' }),
        'node_modules/@acme/base/package.json': JSON.stringify({ name: '@acme/base', tsconfig: 'configs/strict.json' }),
        'node_modules/@acme/base/configs/strict.json': JSON.stringify({ compilerOptions: { paths: { '@x/*': ['./x/*'] } } }),
      })
      assert.deepEqual(aliasesOf(root).aliases, [{ pattern: '@x/*', targets: [join(root, 'node_modules/@acme/base/configs/x/*')] }], 'paths are read from the file that declares them')
    })

    test('a tsconfig that is not JSON, or not an object, is a usage failure naming the file', () => {
      const broken = project({ 'tsconfig.json': '{ "compilerOptions": { "paths": ' })
      assert.match(failureOf(broken), new RegExp(`^${escape(join(broken, 'tsconfig.json'))} is not valid JSON: `))
      const list = project({ 'tsconfig.json': '[]' })
      assert.equal(failureOf(list), `${join(list, 'tsconfig.json')} must hold a JSON object.`)
    })

    test('a tsconfig that cannot be read is a usage failure naming the file', { skip: process.getuid?.() === 0 ? 'root reads any file' : unixOnly('a Windows file has no mode that refuses reading it') }, () => {
      const root = project({ 'tsconfig.json': '{}' })
      chmodSync(join(root, 'tsconfig.json'), 0o000)
      try {
        assert.match(failureOf(root), new RegExp(`^${escape(join(root, 'tsconfig.json'))} could not be read: EACCES`))
      } finally {
        chmodSync(join(root, 'tsconfig.json'), 0o644)
      }
    })

    test('an extended file that is not there, and one that extends itself, are usage failures naming the files', () => {
      const missing = project({ 'tsconfig.json': JSON.stringify({ extends: './base.json' }) })
      assert.equal(failureOf(missing), `${join(missing, 'tsconfig.json')} extends "./base.json", and there is no file for it.`)
      const absent = project({ 'tsconfig.json': JSON.stringify({ extends: '@acme/missing' }) })
      assert.equal(failureOf(absent), `${join(absent, 'tsconfig.json')} extends "@acme/missing", and there is no file for it.`)
      const cycle = project({ 'tsconfig.json': JSON.stringify({ extends: './a.json' }), 'a.json': JSON.stringify({ extends: './tsconfig.json' }) })
      const [leaf, other] = [join(cycle, 'tsconfig.json'), join(cycle, 'a.json')]
      assert.equal(failureOf(cycle), `${leaf} extends itself: ${leaf} extends ${other} extends ${leaf}.`)
    })

    test('settings TypeScript would refuse are usage failures naming the file and the setting', () => {
      const cases: [unknown, string][] = [
        [{ extends: 3 }, 'extends must be a path or a list of paths.'],
        [{ compilerOptions: [] }, 'compilerOptions must be an object.'],
        [{ compilerOptions: { baseUrl: 1 } }, 'baseUrl must be a path.'],
        [{ compilerOptions: { paths: ['a'] } }, 'paths must be an object of patterns and their paths.'],
        [{ compilerOptions: { paths: { '@a/*': 'a/*' } } }, 'paths["@a/*"] must be a list of paths.'],
        [{ compilerOptions: { paths: { '@a/*/*': ['a/*'] } } }, '"@a/*/*" in paths has more than one *.'],
        [{ compilerOptions: { paths: { '@a/*': ['a/*/*'] } } }, '"a/*/*" in paths has more than one *.'],
      ]
      for (const [json, problem] of cases) {
        const root = project({ 'tsconfig.json': JSON.stringify(json) })
        assert.equal(failureOf(root), `${join(root, 'tsconfig.json')}: ${problem}`)
      }
    })
  })

  describe('elidePlaywrightTypeImports', () => {
    test('drops unreferenced non-runtime named imports from @playwright/test while preserving line numbers and runtime refs', () => {
      const mixed = "import { test, expect, Page, APIRequestContext as Req } from '@playwright/test'\n// @param {Page} page\ntest('ok', async ({ page }) => { await expect(page).toBeVisible() })\n"
      const elided = elidePlaywrightTypeImports(mixed)
      assert.equal(elided.split('\n').length, mixed.split('\n').length)
      assert.match(elided, /import \{ test, expect \} from '@playwright\/test'/)
      assert.doesNotMatch(elided, /APIRequestContext/)

      const typeOnly = "import { Page, Locator } from '@playwright/test';\nexport const label = 'hi'\n"
      const blanked = elidePlaywrightTypeImports(typeOnly)
      assert.equal(blanked.split('\n').length, typeOnly.split('\n').length)
      assert.doesNotMatch(blanked, /@playwright\/test/)

      const defaultAndType = "import test, { Page } from '@playwright/test'\ntest('ok', () => {})\n"
      assert.match(elidePlaywrightTypeImports(defaultAndType), /^import test from '@playwright\/test'\n/)

      const runtimeUsed = "import { test, chromium } from '@playwright/test'\nchromium.launch()\n"
      assert.equal(elidePlaywrightTypeImports(runtimeUsed), runtimeUsed, 'keeps referenced non-runtime imports so Node reports them honestly')

      const mentionedInStrings = "import { test, expect, Page, Locator } from '@playwright/test'\ntest('Go to Branding Page', async ({ page }) => {\n  const note = `Using ${'a'} Locator on Page`\n  await expect(page).toBeVisible()\n})\n"
      const elidedStrings = elidePlaywrightTypeImports(mentionedInStrings)
      assert.equal(elidedStrings.split('\n').length, mentionedInStrings.split('\n').length)
      assert.match(elidedStrings, /import \{ test, expect \} from '@playwright\/test'/)
      assert.doesNotMatch(elidedStrings, /\bPage\b.*from '@playwright\/test'/)

      const templateExpr = "import { test, chromium } from '@playwright/test'\nconst label = `Engine: ${chromium.name()}`\n"
      assert.equal(elidePlaywrightTypeImports(templateExpr), templateExpr, 'keeps runtime imports referenced inside template interpolations')
    })
  })
})
