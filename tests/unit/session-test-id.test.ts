import type { TestContext } from 'node:test'
import type { TreeReading, TreeRequest } from '../../src/driver/playwright/tree.ts'
import type { LocatorRecipe } from '../../src/protocol/locator.ts'
import type { CallAnswer, SessionCall, SessionRequest, TryAnswer } from '../../src/session/wire.ts'
import type { FakeBrowser, FakeOptions } from '../support/fake-browser.ts'
import type { RunHolder, RunProject } from './session-run-fixtures.ts'
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { retestChromiumCapabilities } from '../../src/browser/capabilities.ts'
import { configFileName } from '../../src/config/load.ts'
import { declareDriver } from '../../src/driver/capabilities.ts'
import { parse } from '../../src/protocol/schema.ts'
import { tryAnswerSchema, wireName, wireVersion } from '../../src/session/wire.ts'
import { retestVersion } from '../../src/version.ts'
import { lineOf, runConfig, runFile, runHolder, runProject } from './session-run-fixtures.ts'

// C-004 through the door: a try line and a look read a test id from the attribute the config names, on a screen a run
// kept (its run's config, which the held page carries) and on a session `open` opened (the project's config, which the
// holder read). The runs are real runs on the fake browser, whose driver here finds by every locator form; a page given
// a tree reader records the part each look asked for.

const testIdConfig = runConfig.replace('apps: { web:', "testIdAttribute: 'data-test',\n  apps: { web:")
const findsEveryForm: FakeOptions = { capabilities: declareDriver({ driver: 'playwright', drives: 'chromium', who: 'The fake browser' }, [...retestChromiumCapabilities.capabilities, 'locatorForms']) }

type Made = RunHolder & { readonly project: RunProject }

function made(t: TestContext, config: string): Made {
  const project = runProject({ [configFileName]: config })
  const holder = runHolder(project, { fake: findsEveryForm })
  t.after(() => holder.holder.stop('stopped'))
  return { ...holder, project }
}

function ask(holder: Made, call: SessionCall): Promise<CallAnswer> {
  const sent: SessionRequest = { wire: wireName, version: wireVersion, id: 'c-1', retest: retestVersion, config: holder.project.configFile, starter: 'start-mark', ...call }
  return holder.holder.answer(sent)
}

async function tried(holder: Made, session: string, line: string): Promise<TryAnswer> {
  const answer = await ask(holder, { call: 'try', args: { session, line } })
  assert.ok(answer.ok, answer.ok ? '' : answer.failure.message)
  const read = parse(tryAnswerSchema, answer.answer)
  assert.ok(read.ok, read.ok ? '' : JSON.stringify(read.issues))
  return read.value
}

async function lookedIn(holder: Made, session: string, part: string): Promise<void> {
  const answer = await ask(holder, { call: 'look', args: { session, in: part } })
  assert.ok(answer.ok, answer.ok ? '' : answer.failure.message)
}

// Gives a page a tree reader, as the Playwright driver's pages have, that reads an empty tree and records the part each
// look asked for.
function readsTree(page: object): (LocatorRecipe | undefined)[] {
  const asked: (LocatorRecipe | undefined)[] = []
  const readTree = async (request: TreeRequest): Promise<TreeReading> => {
    asked.push(request.within)
    return { ok: true, tree: { nodes: [], left: 0 } }
  }
  Object.defineProperty(page, 'readTree', { value: readTree, configurable: true })
  return asked
}

function clickedSince(browser: FakeBrowser, count: number): unknown[] {
  return browser.commands.slice(count).flatMap((command) => (command.kind === 'click' && 'locator' in command ? [command.locator] : []))
}

describe("the config's test id attribute in a try and a look (C-004)", () => {
  test("a kept screen's try and look read a test id from the attribute of the config its run had", async (t) => {
    const holder = made(t, testIdConfig)
    const ran = await ask(holder, { call: 'run', args: { file: runFile, line: lineOf("test('saves a draft'"), keep: 'on-failure' } })
    assert.ok(ran.ok, ran.ok ? '' : ran.failure.message)
    const [browser] = holder.browsers
    const page = browser?.pages[0]
    assert.ok(browser !== undefined && page !== undefined)
    const before = browser.commands.length
    const clicked = await tried(holder, 's1', "await page.getByTestId('save-task').click()")
    assert.equal(clicked.status, 'passed', JSON.stringify(clicked.failure))
    assert.deepEqual(clickedSince(browser, before), [{ by: 'testId', value: 'save-task', attribute: 'data-test' }])
    const asked = readsTree(page)
    await lookedIn(holder, 's1', 'testId "saved-task"')
    assert.deepEqual(asked, [{ by: 'testId', value: 'saved-task', attribute: 'data-test' }])
  })

  test("an opened session's try and look read a test id from the attribute of the project's config", async (t) => {
    const holder = made(t, testIdConfig)
    const opened = await ask(holder, { call: 'open', args: {} })
    assert.ok(opened.ok, opened.ok ? '' : opened.failure.message)
    // The agent fakes' driver is Retest's own, which reads data-testid alone, so the line is refused naming the
    // attribute the project's config gave it.
    const refused = await tried(holder, 's1', "await page.getByTestId('save-task').click()")
    assert.equal(refused.status, 'failed')
    assert.match(refused.failure?.message ?? '', /cannot find with testIdAttribute/)
    const page = holder.agentBrowsers.at(-1)?.pages.at(-1)
    assert.ok(page !== undefined)
    const asked = readsTree(page)
    await lookedIn(holder, 's1', 'testId "notice"')
    assert.deepEqual(asked, [{ by: 'testId', value: 'notice', attribute: 'data-test' }])
  })

  test('with no attribute in the config, a look reads data-testid, as the part is written', async (t) => {
    const holder = made(t, runConfig)
    const opened = await ask(holder, { call: 'open', args: {} })
    assert.ok(opened.ok, opened.ok ? '' : opened.failure.message)
    const page = holder.agentBrowsers.at(-1)?.pages.at(-1)
    assert.ok(page !== undefined)
    const asked = readsTree(page)
    await lookedIn(holder, 's1', 'testId "notice"')
    assert.deepEqual(asked, [{ by: 'testId', value: 'notice' }])
  })
})
