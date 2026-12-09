import type { AppPixelRules, ScreenshotUse } from '../../src/media/policy.ts'
import type { CommandResult } from '../../src/protocol/commands.ts'
import assert from 'node:assert/strict'
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, test } from 'node:test'
import { appPixelRules, appPixelRulesSchema, decidePixels, defaultAppPixelRules, secretHidden } from '../../src/media/policy.ts'
import { failure } from '../../src/protocol/failures.ts'
import { parse } from '../../src/protocol/schema.ts'
import { RunMedia } from '../../src/runner/run-media.ts'
import { tempProject } from '../support/project.ts'
import { newRunFolder } from '../support/run-harness.ts'
import { endedPid } from './native-fake-tools.ts'
import { fakeMediaStarter, recordProject } from './runner-recording-fakes.ts'

describe('media discovery bounds and cancellation', () => {
  test('runner shutdown cancels media discovery in progress and starts no process', async () => {
    const entered = Promise.withResolvers<void>()
    let cancelled = false
    let starts = 0
    let fallback: ReturnType<typeof setTimeout> | undefined
    const media = new RunMedia({
      location: (signal?: AbortSignal) => new Promise((resolve) => {
        entered.resolve()
        const stop = (): void => {
          cancelled = true
          clearTimeout(fallback)
          resolve('Discovery was stopped.')
        }
        signal?.addEventListener('abort', stop, { once: true })
        fallback = setTimeout(() => {
          signal?.removeEventListener('abort', stop)
          resolve('Discovery was not cancelled.')
        }, 100)
      }),
      start: () => {
        starts++
        return Promise.reject(new Error('no process may start'))
      },
      emit: () => undefined,
      timeouts: { start: 1000, close: 100, leftovers: 100 },
      runFolder: newRunFolder(),
    })
    const acquired = media.acquire()
    await entered.promise
    try {
      assert.equal(await media.close(), undefined)
      assert.equal(cancelled, true)
      assert.ok(!(await acquired).ok)
      assert.equal(starts, 0)
    } finally {
      clearTimeout(fallback)
    }
  })

  test('a run interruption cancels its in-progress discovery before a recording or capture starts', async () => {
    const root = tempProject({
      'retest.config.ts': `import {chromium,defineConfig} from 'retest';export default defineConfig({apps:{web:chromium({baseUrl:'http://127.0.0.1:4173',executablePath:'/fake/chrome'})},recording:{record:true}})`,
      'tests/one.retest.ts': `import {test} from 'retest';test('one',async({page})=>{await page.goto('/')})`,
    })
    const controller = new AbortController()
    const fake = fakeMediaStarter()
    let cancelled = false
    let fallback: ReturnType<typeof setTimeout> | undefined
    try {
      const run = await recordProject(root, {
        files: ['tests/one.retest.ts'],
        signal: controller.signal,
        startMedia: fake.start,
        discoverMedia: (_env, _timeoutMs, signal) => new Promise((resolve) => {
          const stop = (): void => {
            cancelled = true
            clearTimeout(fallback)
            resolve('Discovery was stopped.')
          }
          signal?.addEventListener('abort', stop, { once: true })
          fallback = setTimeout(() => {
            signal?.removeEventListener('abort', stop)
            resolve('Discovery was not cancelled.')
          }, 100)
          controller.abort('SIGINT')
        }),
      })
      assert.equal(cancelled, true)
      assert.equal(run.result.exitCode, 130)
      assert.equal(fake.started.length, 0)
      assert.equal(run.browsers.flatMap((browser) => browser.framed.flatMap((page) => page.sources)).length, 0)
      assert.equal(run.result.files[0]?.tests[0]?.recordings?.[0]?.status, 'unavailable')
    } finally {
      clearTimeout(fallback)
    }
  })
})

describe('media leftover sweeps', () => {
  test('a media sweep reports an unmarked live owner and leaves its run and outputs alone', async () => {
    const root = tempProject({ 'retest.config.ts': `import { chromium, defineConfig } from 'retest'; export default defineConfig({apps:{web:chromium({baseUrl:'http://127.0.0.1:4173',executablePath:'/fake/chrome'})},recording:{record:true}})`, 'tests/one.retest.ts': `import { expect,test } from 'retest'; test('one', async({page})=>{await page.goto('/');await expect(page.getByTestId('save-task')).toBeVisible()})` })
    const previous = await recordProject(root, { files: ['tests/one.retest.ts'], startMedia: fakeMediaStarter().start })
    const current = newRunFolder()
    const old = join(dirname(current), 'legacy')
    renameSync(previous.folder, old)
    rmSync(join(old, 'result.json'))
    const original = previous.events.map((event) => JSON.stringify(event.type === 'media.started' ? { ...event, media: { ...event.media, owner: { pid: process.pid, startedAt: 'Thu Jan 1 00:00:00 1970' } } } : event)).join('\n') + '\n'
    writeFileSync(join(old, 'events.jsonl'), original)
    const fake = fakeMediaStarter()
    const run = await recordProject(root, { files: ['tests/one.retest.ts'], startMedia: fake.start, folder: current })
    assert.deepEqual(fake.started[0]?.leftoverRequests, [])
    const notes = run.events.filter((event) => event.type === 'media.leftovers')
    assert.equal(notes.length, 1)
    assert.match(JSON.stringify(notes), /cannot confirm.*time zone/)
    assert.ok(notes.some((note) => note.type === 'media.leftovers' && note.problem?.includes(`Remove ${join(old, 'events.jsonl')} once no runner is running.`) === true))
    assert.equal(readFileSync(join(old, 'events.jsonl'), 'utf8'), original)
    const pid = await endedPid()
    writeFileSync(join(old, 'events.jsonl'), previous.events.map((event) => JSON.stringify(event.type === 'media.started' ? { ...event, media: { ...event.media, owner: { pid, startedAt: 'Thu Jan 1 00:00:00 1970' } } } : event)).join('\n') + '\n')
    const recovered = fakeMediaStarter({ leftovers: (output) => ({ status: 'ok', output, files: [{ path: `${output}.mp4.partial`, kind: 'video_partial', byteLength: 512 }], removed: true, skipped: [] }) })
    const swept = Promise.withResolvers<void>()
    const next = await recordProject(root, {
      files: ['tests/one.retest.ts'],
      startMedia: recovered.start,
      folder: join(dirname(current), 'after-absence'),
      onEvent: (event) => {
        if (event.type === 'media.leftovers' && event.status === 'ok') swept.resolve()
      },
      fake: {
        holdAnswer: async (command) => {
          if (command.kind !== 'goto') return
          const bound = setTimeout(() => swept.reject(new Error('the absent legacy owner never produced a leftover observation')), 1000)
          try {
            await swept.promise
          } finally {
            clearTimeout(bound)
          }
        },
      },
    })
    const recording = previous.events.find((event) => event.type === 'recording.started')
    assert.ok(recording?.type === 'recording.started')
    assert.deepEqual(recovered.started[0]?.leftoverRequests, [{ output: join(old, recording.path.replace(/\.mp4$/, '')), remove: true }])
    assert.equal(next.result.files[0]?.tests[0]?.status, 'passed')
    assert.equal(next.events.filter((event) => event.type === 'media.leftovers' && event.status === 'ok').length, 1)
  })
})

describe('pixel capture policy rules', () => {
  const uses: readonly ScreenshotUse[] = ['failure', 'evaluation', 'comparison', 'step']
  const decided = (rules: AppPixelRules, marked: boolean): string[] => uses.map((use) => {
    const decision = decidePixels(rules, marked, 'web', use)
    return decision.capture ? 'capture' : decision.withheld
  })

  test('both are allowed unless the config says never', () => {
    assert.deepEqual(defaultAppPixelRules, { screenshots: 'allowed', recordings: 'allowed' })
    assert.deepEqual(appPixelRules(undefined), defaultAppPixelRules)
    assert.deepEqual(appPixelRules({ recordings: 'never' }), { screenshots: 'allowed', recordings: 'never' })
    assert.equal(parse(appPixelRulesSchema, { screenshots: 'never' }).ok, true)
    assert.equal(parse(appPixelRulesSchema, { screenshots: 'blurred' }).ok, false)
    assert.equal(parse(appPixelRulesSchema, { videos: 'never' }).ok, false)
  })

  test('screenshots: never withholds every single capture of the app, marked or not', () => {
    const never: AppPixelRules = { screenshots: 'never', recordings: 'allowed' }
    assert.deepEqual(decided(never, false), ['app_rules', 'app_rules', 'app_rules', 'app_rules'])
    assert.deepEqual(decided(never, true), ['app_rules', 'app_rules', 'app_rules', 'app_rules'])
    const decision = decidePixels(never, false, 'web', 'failure')
    assert.equal(decision.capture ? '' : decision.message, 'The config does not allow screenshots of web, so Retest took none.')
  })

  test('a marked session gives a judge no picture and keeps no failure picture; comparisons and step pictures go on', () => {
    assert.deepEqual(decided(defaultAppPixelRules, false), ['capture', 'capture', 'capture', 'capture'])
    assert.deepEqual(decided(defaultAppPixelRules, true), ['secret_entry', 'secret_entry', 'capture', 'capture'])
    const decision = decidePixels(defaultAppPixelRules, true, 'web', 'evaluation')
    assert.equal(decision.capture ? '' : decision.message, 'Retest took no picture of web because a secret it typed may show there.')
    const failed = decidePixels(defaultAppPixelRules, true, 'web', 'failure')
    assert.equal(failed.capture ? '' : failed.message, 'Retest took no failure screenshot of web because a secret it typed may show there.')
  })

  test('a secret fill takes off its mark only when the driver says the field masks its text, or that no input was sent', () => {
    const filled = (masks?: boolean): CommandResult => ({ ok: true, kind: 'fill', ...(masks === undefined ? {} : { masks }) })
    // A driver that says nothing of the field leaves the session marked, as a failed fill whose input may have gone does.
    assert.deepEqual([filled(true), filled(false), filled()].map((result) => secretHidden(result, undefined)), [true, false, false])
    const failed: CommandResult = { ok: false, failure: failure('timeout', 'The fill did not answer.') }
    assert.deepEqual((['not_sent', 'sent', 'unknown', undefined] as const).map((input) => secretHidden(failed, input)), [true, false, false, false])
  })
})
