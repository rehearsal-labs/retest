import type { PageCommand } from '../../src/protocol/commands.ts'
import assert from 'node:assert/strict'
import { describe, test as check } from 'node:test'
import { RetestError } from '../../src/api/failure.ts'
import { expect as playwrightExpect, test as playwrightTest } from '../../src/playwright/index.ts'
import { guard } from '../../src/playwright/not-yet.ts'
import { callLoosely } from '../support/api/call-loosely.ts'
import { inProcessRun, pageWithText } from '../support/api/in-process-run.ts'

const file = 'tests/unit/playwright-subset.test.ts'
const saved = pageWithText('Saved')
const notYet = (member: string): string => `${member} is not supported yet by Retest's Playwright compatibility.`

type GuardedPage = ReturnType<typeof guard<Parameters<Parameters<ReturnType<typeof inProcessRun>['runPage']>[0]>[0]['page']>>

/** The commands a test body sent, each as its kind and, for a select, the options it named. */
function selects(commands: readonly PageCommand[]): unknown[] {
  return commands.map((command) => (command.kind === 'select' ? [command.kind, command.choices, command.multiple] : [command.kind]))
}

describe("selectOption under Retest's Playwright compatibility", () => {
  check('an option named by its label or by its value goes to Retest’s select, and { timeout } goes with it', async () => {
    const { runPage, commands } = inProcessRun(file, saved)
    const verdict = await runPage(async ({ page }) => {
      const guarded = guard(page, 'page')
      await callLoosely(guarded.getByLabel('Priority'), 'selectOption', [{ label: 'High' }])
      await callLoosely(guarded.getByLabel('Plan'), 'selectOption', [{ value: 'team' }, { timeout: 500 }])
      await callLoosely(guarded.getByLabel('Plan'), 'selectOption', [{ value: 'team', label: undefined }])
      await playwrightExpect(guarded.getByTestId('saved-task')).toBeVisible()
    })
    assert.equal(verdict.status, 'passed', verdict.failure?.message)
    assert.deepEqual(selects(commands), [
      ['select', [{ label: 'High' }], undefined],
      ['select', [{ value: 'team' }], undefined],
      ['select', [{ value: 'team' }], undefined],
      ['observe'],
    ])
  })

  check("a bare string, a list, an index and an option named two ways go to Retest's own selectOption, which answers the values it chose", async () => {
    // Lane D3 (C-020): Retest's selectOption takes Playwright's forms on the Playwright driver; on Retest's own drivers the
    // runner refuses it by name until they go in this release.
    const answering = (command: PageCommand): ReturnType<typeof saved> => (command.kind === 'select' ? { ok: true, kind: 'select', changed: true, values: ['high'] } : saved(command, ''))
    const { runPage, commands } = inProcessRun(file, answering)
    const answers: unknown[] = []
    const verdict = await runPage(async ({ page }) => {
      const priority = guard(page, 'page').getByLabel('Priority')
      answers.push(await callLoosely(priority, 'selectOption', ['High']))
      answers.push(await callLoosely(priority, 'selectOption', [[{ label: 'High' }, 'low']]))
      answers.push(await callLoosely(priority, 'selectOption', [{ index: 2 }, { timeout: 500 }]))
      answers.push(await callLoosely(priority, 'selectOption', [{ value: 'high', label: 'High' }]))
    })
    assert.equal(verdict.status, 'passed', verdict.failure?.message)
    const choices = (choices: unknown[], multiple?: true) => ({ kind: 'select', locator: { by: 'label', text: 'Priority', exact: false }, choices, ...(multiple === undefined ? {} : { multiple }), method: 'selectOption' })
    assert.deepEqual(commands, [choices([{ text: 'High' }]), choices([{ label: 'High' }, { text: 'low' }], true), choices([{ index: 2 }]), choices([{ label: 'High', value: 'high' }])])
    assert.deepEqual(answers, [['high'], ['high'], ['high'], ['high']])
  })

  check('null and an option Retest has no answer for each fail by name and send nothing', async () => {
    const cases: [string, string, (page: GuardedPage) => unknown][] = [
      ['locator.selectOption(null)', 'usage', (page) => callLoosely(page.getByLabel('Priority'), 'selectOption', [null])],
      ['locator.selectOption(values, { force })', 'unsupported', (page) => callLoosely(page.getByLabel('Priority'), 'selectOption', [{ label: 'High' }, { force: true }])],
      ['locator.selectOption(values, options, …)', 'unsupported', (page) => callLoosely(page.getByLabel('Priority'), 'selectOption', [{ label: 'High' }, {}, 'extra'])],
    ]
    for (const [member, failed, use] of cases) {
      const { runPage, commands } = inProcessRun(file, saved)
      const verdict = await runPage(({ page }) => use(guard(page, 'page')))
      assert.equal(verdict.failure?.class, failed, member)
      if (failed === 'unsupported') assert.ok(verdict.failure?.message.startsWith(notYet(member)), `${member}: ${verdict.failure?.message}`)
      else assert.match(verdict.failure?.message ?? '', /^selectOption\(\) takes an option's value or label/)
      assert.deepEqual(commands, [], `${member} sent nothing`)
    }
  })

  check('a locator says it has selectOption, and anything other than an option goes to Retest’s own check', async () => {
    const { runPage, commands } = inProcessRun(file, saved)
    const verdict = await runPage(async ({ page }) => {
      const locator = guard(page, 'page').getByLabel('Priority')
      assert.ok('selectOption' in locator)
      await callLoosely(locator, 'selectOption', [42])
    })
    assert.equal(verdict.failure?.class, 'usage')
    assert.match(verdict.failure?.message ?? '', /^selectOption\(\) takes an option's value or label/)
    assert.deepEqual(commands, [])
  })
})

describe("what Playwright's calls answer and Retest's do not", () => {
  check('the values selectOption answers and the response goto answers fail by name when read, at the line that reads them', async () => {
    for (const [member, use] of [
      ['The values locator.selectOption() returns', async (page: GuardedPage) => Reflect.get(Object(await callLoosely(page.getByLabel('Plan'), 'selectOption', [{ label: 'Team' }])), 'length')],
      ['The response page.goto() returns', async (page: GuardedPage) => Reflect.get(Object(await page.goto('/')), 'status')],
      ['The response page.reload() returns', async (page: GuardedPage) => Reflect.get(Object(await page.reload()), 'ok')],
      ['The response page.goBack() returns', async (page: GuardedPage) => Reflect.get(Object(await page.goBack()), 'url')],
      ['The response page.goForward() returns', async (page: GuardedPage) => Reflect.get(Object(await page.goForward()), 'headers')],
    ] as const) {
      const { runPage, commands } = inProcessRun(file, saved)
      const verdict = await runPage(({ page }) => use(guard(page, 'page')))
      assert.equal(verdict.failure?.class, 'unsupported', member)
      assert.equal(verdict.failure?.message, notYet(member))
      assert.equal(verdict.failure?.location?.file, file)
      assert.equal(commands.length, 1, `${member}: the call itself was sent once`)
    }
  })

  check('a test that awaits a call and leaves its answer alone passes, and printing or serialising the answer finds nothing', async () => {
    const { runPage, commands } = inProcessRun(file, saved)
    const verdict = await runPage(async ({ page }) => {
      const guarded = guard(page, 'page')
      const response = await guarded.goto('/')
      assert.equal(JSON.stringify(response), '{}')
      assert.equal(typeof response, 'object')
      const caught = await guarded.reload().catch(() => 'rejected')
      assert.notEqual(caught, 'rejected')
      await Promise.all([callLoosely(guarded.getByLabel('Plan'), 'selectOption', [{ value: 'team' }])])
      await playwrightExpect(guarded.getByTestId('saved-task')).toBeVisible()
    })
    assert.equal(verdict.status, 'passed', verdict.failure?.message)
    assert.deepEqual(commands.map((command) => command.kind), ['goto', 'reload', 'select', 'observe'])
  })

  check('a call nothing awaited is still reported as not awaited', async () => {
    const { runPage } = inProcessRun(file, saved)
    const verdict = await runPage(({ page }) => {
      void guard(page, 'page').goto('/')
    })
    assert.equal(verdict.failure?.class, 'not_awaited', verdict.failure?.message)
  })
})

describe("a row by name under Retest's Playwright compatibility", () => {
  // D163: the Playwright driver finds a row by its cells' text, as Playwright does, so the compatibility hands it to
  // Retest as the file wrote it; Retest's own drivers refuse it by name in the runner until they go.
  check('reaches Retest as the file wrote it, on a page and on a locator, beside a row by position and other roles by name', async () => {
    const { runPage, commands } = inProcessRun(file, saved)
    const verdict = await runPage(async ({ page }) => {
      const guarded = guard(page, 'page')
      await guarded.getByRole('row', { name: 'Grace Hopper' }).click()
      await guarded.getByTestId('team').getByRole('row', { name: /Grace/ }).click()
      await guarded.getByRole('row').nth(2).getByRole('cell', { name: 'Grace Hopper' }).click()
      await guarded.getByRole('columnheader', { name: 'Role' }).click()
      await playwrightExpect(guarded.getByTestId('saved-task')).toBeVisible()
    })
    assert.equal(verdict.status, 'passed', verdict.failure?.message)
    assert.deepEqual(commands.map((command) => command.kind), ['click', 'click', 'click', 'click', 'observe'])
    assert.deepEqual(
      commands.slice(0, 2).map((command) => ('locator' in command ? command.locator : undefined)),
      [
        { by: 'role', role: 'row', name: 'Grace Hopper', exact: false },
        { by: 'role', role: 'row', name: { pattern: 'Grace', flags: '' }, within: [{ by: 'testId', value: 'team' }] },
      ],
    )
  })
})

describe("what a saved sign-in state needs under Retest's Playwright compatibility", () => {
  // Workflow family 3 stays out of the comparison's corpus for these two refusals.
  check('test.use and page.context fail by name', async () => {
    let refusal: unknown
    try {
      Reflect.get(playwrightTest, 'use')
    } catch (error) {
      refusal = error
    }
    assert.ok(refusal instanceof RetestError)
    assert.equal(refusal.failure.message, notYet('test.use'))
    const { runPage, commands } = inProcessRun(file, saved)
    const verdict = await runPage(({ page }) => Reflect.get(guard(page, 'page'), 'context'))
    assert.deepEqual([verdict.failure?.class, verdict.failure?.message], ['unsupported', notYet('page.context')])
    assert.deepEqual(commands, [])
  })
})
