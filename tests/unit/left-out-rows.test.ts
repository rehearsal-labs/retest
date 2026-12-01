import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { test as retestTest } from '../../src/index.ts'
import { leftOutMembers, leftOutMessage } from '../../src/api/left-out.ts'
import { validateConfig } from '../../src/config/validate.ts'
import { gotoSchemeRefusal, leftOutSentence } from '../../src/protocol/left-out.ts'
import { inProcessRun, pageWithText } from '../support/api/in-process-run.ts'

// The rows of the surface that stay out of 0.6.0 and were refused only by a generic sentence or not at all (the step's
// checklist, second list). Each is now refused by name in the one form: what it is, what to use instead where Retest has
// something, and the raw access sentence where raw access has it.

const file = 'tests/unit/left-out-rows.test.ts'
const page = pageWithText('Release checklist')
const raw = (what: string): string => `Raw Playwright access has ${what}: give the test { raw: true } and call page.raw().`

// Runs `use` inside a test on the in-process page, and gives its failure and what reached the page.
async function refusedIn(use: (handle: Parameters<Parameters<ReturnType<typeof inProcessRun>['runPage']>[0]>[0]['page']) => unknown): Promise<{ readonly failure: { readonly class: string; readonly message: string; readonly details?: unknown } | undefined; readonly sent: number }> {
  const { runPage, commands } = inProcessRun(file, page)
  const verdict = await runPage(({ page: handle }) => use(handle))
  return { failure: verdict.failure, sent: commands.length }
}

function call(target: unknown, method: string, args: readonly unknown[]): unknown {
  const value: unknown = Reflect.get(Object(target), method)
  assert.equal(typeof value, 'function', method)
  return typeof value === 'function' ? Reflect.apply(value, target, args) : undefined
}

describe('the rows that stay out of 0.6.0', () => {
  test("C-028: dragTo()'s sourcePosition, targetPosition and trial are refused by name, with where Retest presses, and nothing is sent", async () => {
    const centre = "Retest presses at the element's centre and drops at the target's centre."
    for (const [option, instead] of [
      ['sourcePosition', centre],
      ['targetPosition', centre],
      ['trial', 'Check the element with expect() instead.'],
    ] as const) {
      const { failure, sent } = await refusedIn((handle) => call(handle.getByTestId('card'), 'dragTo', [handle.getByTestId('slot'), { [option]: option === 'trial' ? true : { x: 1, y: 1 } }]))
      const what = `locator.dragTo({ ${option} })`
      assert.equal(failure?.class, 'unsupported', option)
      assert.equal(failure?.message, `${what} is not in Retest. ${instead} ${raw(what)}`)
      assert.equal(sent, 0)
    }
    // A name that is nobody's still meets the generic sentence.
    const { failure } = await refusedIn((handle) => call(handle.getByTestId('card'), 'dragTo', [handle.getByTestId('slot'), { delay: 5 }]))
    assert.equal(failure?.message, 'Unknown dragTo() option "delay". Its options are steps and timeout.')
  })

  test("C-030: a download's and a file picker's rarer members are refused by name, never a TypeError", () => {
    assert.deepEqual(
      leftOutMembers.download.map((member) => leftOutMessage('download', member)),
      [
        `download.url() is not in Retest. ${raw('download.url()')}`,
        `download.failure() is not in Retest. ${raw('download.failure()')}`,
        `download.cancel() is not in Retest. ${raw('download.cancel()')}`,
        `download.createReadStream() is not in Retest. Read the saved file at download.path(). ${raw('download.createReadStream()')}`,
        `download.delete() is not in Retest. ${raw('download.delete()')}`,
        `download.page() is not in Retest. ${raw('download.page()')}`,
      ],
    )
    assert.deepEqual(
      leftOutMembers.fileChooser.map((member) => leftOutMessage('fileChooser', member)),
      [
        `fileChooser.element() is not in Retest. ${raw('fileChooser.element()')}`,
        `fileChooser.page() is not in Retest. ${raw('fileChooser.page()')}`,
        `fileChooser.isMultiple() is not in Retest. Read chooser.multiple. ${raw('fileChooser.isMultiple()')}`,
      ],
    )
  })

  test('C-034: page.close({ runBeforeUnload }) is refused by name, and closes nothing', async () => {
    const { failure, sent } = await refusedIn((handle) => call(handle, 'close', [{ runBeforeUnload: true }]))
    assert.equal(failure?.message, `page.close({ runBeforeUnload }) is not in Retest. Retest's close() runs the page's beforeunload handlers first, as a person closing it would. Leave the option out. ${raw('page.close({ runBeforeUnload })')}`)
    assert.equal(sent, 0)
  })

  test("C-136: test.step()'s timeout and box are refused by name, and say nothing of raw access, which has no test runner", async () => {
    for (const [option, instead] of [
      ['timeout', 'Leave the option out: the step has the time its test has left.'],
      ['box', 'Leave the option out.'],
    ] as const) {
      const { failure } = await refusedIn(() => call(retestTest, 'step', ['saves', () => undefined, { [option]: option === 'box' ? true : 1000 }]))
      assert.equal(failure?.class, 'unsupported', option)
      assert.equal(failure?.message, `test.step(name, body, { ${option} }) is not in Retest. ${instead}`)
    }
    const { failure } = await refusedIn(() => call(retestTest, 'step', ['saves', () => undefined, 'extra']))
    assert.equal(failure?.message, 'test.step() takes a name and a function: test.step(name, fn).')
  })

  test('C-159: goto() to an address that is neither http nor https says so on every driver, with the raw access sentence', () => {
    assert.equal(gotoSchemeRefusal('data:'), `goto() to a data: address is not in Retest: goto opens http and https addresses. ${raw('goto() to a data: address')}`)
    assert.equal(gotoSchemeRefusal('file:'), `goto() to a file: address is not in Retest: goto opens http and https addresses. ${raw('goto() to a file: address')}`)
  })

  test("C-161: a browser target's rarer launch and context options are refused by name, and say nothing of raw access", () => {
    const keys = { bypassCSP: true, javaScriptEnabled: false, contrast: 'more', slowMo: 50, downloadsPath: '/tmp', args: ['--no-sandbox'], ignoreDefaultArgs: true, firefoxUserPrefs: {} }
    const result = validateConfig({ apps: { web: { browser: 'chromium', baseUrl: 'http://127.0.0.1:4173', ...keys } } }, '/work/retest.config.ts')
    assert.ok(!result.ok)
    const sandbox = 'it can turn off the sandbox or the popup blocker, or open a debugging port'
    assert.deepEqual(result.failure.message.split('\n').slice(1).map((line) => line.trim()), [
      'apps.web.bypassCSP: bypassCSP is not in Retest.',
      'apps.web.javaScriptEnabled: javaScriptEnabled is not in Retest.',
      'apps.web.contrast: contrast is not in Retest.',
      'apps.web.slowMo: slowMo is not in Retest.',
      "apps.web.downloadsPath: downloadsPath is not in Retest. A download's path() and saveAs() give its file.",
      `apps.web.args: args is not in Retest: ${sandbox}.`,
      `apps.web.ignoreDefaultArgs: ignoreDefaultArgs is not in Retest: ${sandbox}.`,
      `apps.web.firefoxUserPrefs: firefoxUserPrefs is not in Retest: ${sandbox}.`,
    ])
    assert.equal(leftOutSentence({ what: 'slowMo', raw: false }), 'slowMo is not in Retest.')
  })

  test('C-167: page.frame(name) and page.frame({ name, url }) are refused by name, with how Retest opens a frame', async () => {
    const instead = `Open the frame by its element, as in page.frame(page.locator('iframe[name="payment"]')).`
    for (const [argument, what] of [
      ['payment', 'page.frame(name)'],
      [{ name: 'payment' }, 'page.frame({ name })'],
      [{ url: /checkout/ }, 'page.frame({ url })'],
    ] as const) {
      const { failure, sent } = await refusedIn((handle) => call(handle, 'frame', [argument]))
      assert.equal(failure?.class, 'unsupported', what)
      assert.equal(failure?.message, `${what} is not in Retest. ${instead} ${raw(what)}`)
      assert.equal(sent, 0)
    }
  })
})
