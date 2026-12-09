import type { TestContext } from 'node:test'
import type { EventOf, FinishedRun } from './cli-harness.ts'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { resultFile } from '../../src/protocol/run-folder.ts'
import { browserPath, servePages } from './browser-harness.ts'
import { budgets, configSource, eventsOf, readResult, runCli, runProject, scratchFolder, testNamed, writeFiles, writeProject } from './cli-harness.ts'
import { engineUnderTest } from './engines.ts'

// toMatchAriaSnapshot through `retest run`: inline snapshots and patterns, named baselines written by
// --update-snapshots, the refusals, secrets and password fields in trees and diffs, and a Playwright file.

const email = 'sam@example.test'
const pages = {
  '/': '<main><h2>Checkout</h2><p>Order 4821</p><button>Pay $49</button></main>',
  '/late': `<main><h2>Checkout</h2><p>Order 4821</p></main><script>setTimeout(() => document.querySelector('main').insertAdjacentHTML('beforeend', '<button>Pay $49</button>'), 600)</script>`,
  '/changed': '<main><h2>Checkout</h2><p>Order 4821</p><button>Pay $59</button></main>',
  '/form': `<main><label>Email <input id="email"></label><label>Password <input id="password" type="password"></label><p id="account"></p></main>
<script>document.getElementById('email').addEventListener('input', (event) => { document.getElementById('account').textContent = 'Account ' + event.target.value })</script>`,
}

const tree = ['- main:', '  - heading "Checkout" [level=2]', '  - paragraph: Order 4821', '  - button "Pay $49"']

const tests = `import { expect, secret, test } from '@rehearsal-labs/retest'

test('an inline snapshot matches once the page shows it', { apps: ['web'] }, async ({ web }) => {
  await web.goto('/late')
  await expect(web.getByRole('main')).toMatchAriaSnapshot(\`
    - main:
      - heading "Checkout" [level=2]
      - paragraph: Order 4821
      - button "Pay $49"
  \`)
})

test('a name written as a pattern matches by it', { apps: ['web'] }, async ({ web }) => {
  await web.goto('/changed')
  await expect(web).toMatchAriaSnapshot(\`
    - main:
      - heading /^Check/ [level=2]
      - paragraph: Order 4821
      - button /Pay \\\\$\\\\d+/
  \`)
})

test('an inline snapshot fails with a line diff', { apps: ['web'] }, async ({ web }) => {
  await web.goto('/changed')
  await expect(web.getByRole('main')).toMatchAriaSnapshot(\`
    - main:
      - heading "Checkout" [level=2]
      - paragraph: Order 4821
      - button "Pay $49"
  \`, { timeout: 1000 })
})

test('the page matches its baseline', { apps: ['web'] }, async ({ web }) => {
  await web.goto('/late')
  await expect(web).toMatchAriaSnapshot('checkout')
})

test('a changed page fails against its baseline', { apps: ['web'] }, async ({ web }) => {
  await web.goto('/changed')
  await expect(web).toMatchAriaSnapshot('checkout', { timeout: 1000 })
})

test('a typed secret matches its baseline by name', { apps: ['web'] }, async ({ web }) => {
  await web.goto('/form')
  await web.getByLabel('Email').fill(secret('email'))
  await web.getByLabel('Password').fill('typed-in-plain')
  await expect(web.getByText(/^Account /)).toBeVisible()
  await expect(web.getByRole('main')).toMatchAriaSnapshot('form')
})

test('a typed secret stays hidden in a diff', { apps: ['web'] }, async ({ web }) => {
  await web.goto('/form')
  await web.getByLabel('Email').fill(secret('email'))
  await expect(web.getByRole('main')).toMatchAriaSnapshot('- main', { timeout: 1000 })
})

test('.not is refused', { apps: ['web'] }, async ({ web }) => {
  await web.goto('/')
  await expect(web).not.toMatchAriaSnapshot('- main')
})

test('an empty snapshot is refused', { apps: ['web'] }, async ({ web }) => {
  await web.goto('/')
  await expect(web).toMatchAriaSnapshot('   ')
})
`

describe('ARIA snapshots', () => {
  const engine = engineUnderTest()
  const timeouts = budgets()
  const file = 'tests/aria.retest.ts'
  const checkout = 'tests/__snapshots__/aria.retest.ts/checkout.aria.yml'
  const form = 'tests/__snapshots__/aria.retest.ts/form.aria.yml'

  async function project(t: TestContext): Promise<string> {
    const { url } = await servePages(t, pages)
    const web = engine.target(`baseUrl: ${JSON.stringify(url)}`)
    return writeProject(t, { 'retest.config.ts': configSource(`{ apps: { web: ${web} }, secrets: { email: env('RETEST_ARIA_EMAIL') } }`), [file]: tests })
  }

  function run(t: TestContext, root: string, grep: string, more: { args?: string[]; reporter?: 'human' | 'agent' } = {}): Promise<FinishedRun> {
    return runProject(t, root, { timeouts, args: ['--grep', grep, ...(more.args ?? [])], env: { RETEST_ARIA_EMAIL: email }, ...(more.reporter === undefined ? {} : { reporter: more.reporter }) })
  }

  function failed(finished: FinishedRun, name: string): EventOf<'assertion.failed'> {
    const found = testNamed(finished, name)
    const event = eventsOf(finished.events, 'assertion.failed').find((each) => each.testId === found.testId)
    assert.ok(event !== undefined, `${name} has a failed assertion; it ended ${found.status}: ${JSON.stringify(found.failure)}`)
    return event
  }

  test('an inline snapshot waits for its tree, matches a name by its pattern, counts as a check of the page, and fails with a line diff', async (t) => {
    const root = await project(t)
    const passing = await run(t, root, '/matches once|matches by it/')
    assert.equal(passing.exit.code, 0, passing.stdout + passing.stderr)
    for (const name of ['an inline snapshot matches once the page shows it', 'a name written as a pattern matches by it']) {
      assert.equal(testNamed(passing, name).status, 'passed', 'an ARIA snapshot is a check of the page, so no must-check warning')
    }
    const judged = eventsOf(passing.events, 'assertion.passed').find((event) => event.matcher === 'toMatchAriaSnapshot')
    assert.equal(judged?.judgedBy, 'parent')
    assert.equal(judged?.actual?.text, tree.join('\n'))

    const failing = await run(t, root, 'fails with a line diff')
    assert.equal(failing.exit.code, 1, failing.stderr)
    const diff = failed(failing, 'an inline snapshot fails with a line diff')
    assert.equal(diff.failure.class, 'check_failed')
    assert.match(diff.failure.message, /^The ARIA tree of getByRole\('main'\) does not match the snapshot\. Looked \d+ times? in 1000 ms\.$/)
    assert.equal(diff.expected?.text, tree.join('\n'))
    assert.equal(diff.actual?.text, tree.join('\n').replace('$49', '$59'))

    const agent = await run(t, root, 'fails with a line diff', { reporter: 'agent' })
    assert.match(agent.stdout, /\n {2}- expected \+ received\n {4}- main:\n(?: {4}.*\n)* {2}- {3}- button "Pay \$49"\n {2}\+ {3}- button "Pay \$59"\n {2}waited /)
    const human = await run(t, root, 'fails with a line diff', { reporter: 'human' })
    assert.match(human.stdout, /\n\s+- {3}- button "Pay \$49"\n\s+\+ {3}- button "Pay \$59"\n/)
  })

  test('a named baseline is missing, then written by --update-snapshots, then matched and failed with a diff', async (t) => {
    const root = await project(t)
    const first = await run(t, root, 'the page matches its baseline')
    assert.equal(first.exit.code, 1, first.stderr)
    const missing = testNamed(first, 'the page matches its baseline').failure
    assert.equal(missing?.class, 'check_failed')
    assert.equal(missing?.message, `No baseline named "checkout" exists at ${checkout}. Run with --update-snapshots to save the tree as the baseline.`)
    assert.equal(existsSync(join(root, checkout)), false)

    const updated = await run(t, root, 'the page matches its baseline', { args: ['--update-snapshots'] })
    assert.equal(updated.exit.code, 0, updated.stdout + updated.stderr)
    assert.equal(updated.result?.baselinesWritten, 1)
    const written = eventsOf(updated.events, 'baseline.written')
    assert.deepEqual(written.map((event) => [event.name, event.path, event.width, event.replaced]), [['checkout', checkout, undefined, false]])
    assert.equal(readFileSync(join(root, checkout), 'utf8'), `${tree.join('\n')}\n`, 'the late button is in the tree, which held still before it was written')

    const compared = await run(t, root, '/against its baseline|matches its baseline/')
    assert.equal(compared.exit.code, 1, compared.stderr)
    assert.equal(testNamed(compared, 'the page matches its baseline').status, 'passed')
    assert.equal(eventsOf(compared.events, 'baseline.written').length, 0)
    const changed = failed(compared, 'a changed page fails against its baseline')
    assert.equal(changed.expected?.text, tree.join('\n'))
    assert.equal(changed.actual?.text, tree.join('\n').replace('$49', '$59'))
  })

  test('a typed secret reads as its name in the baseline and the diff, and a password field shows no value', async (t) => {
    const root = await project(t)
    const updated = await run(t, root, 'matches its baseline by name', { args: ['--update-snapshots'] })
    assert.equal(updated.exit.code, 0, updated.stdout + updated.stderr)
    const saved = readFileSync(join(root, form), 'utf8')
    assert.equal(saved, '- main:\n  - text: Email\n  - textbox "Email": {{email}}\n  - text: Password\n  - textbox "Password": •••\n  - paragraph: Account {{email}}\n')

    const compared = await run(t, root, '/by name|hidden in a diff/', { reporter: 'agent' })
    assert.equal(compared.exit.code, 1, compared.stderr)
    assert.match(compared.stdout, /\+ {3}- paragraph: Account \{\{email\}\}/)
    for (const text of [compared.stdout, readFileSync(join(compared.output, 'events.jsonl'), 'utf8'), saved]) {
      assert.ok(!text.includes(email) && !text.includes('typed-in-plain'), 'no tree, diff or record holds the value')
    }
  })

  test('.not and an empty snapshot are refused', async (t) => {
    const root = await project(t)
    const refused = await run(t, root, '/is refused|are refused/')
    assert.equal(refused.exit.code, 1, refused.stderr)
    assert.deepEqual([testNamed(refused, '.not is refused').failure?.class, testNamed(refused, '.not is refused').failure?.message], ['usage', 'toMatchAriaSnapshot has no .not, since a tree that differs in any line would pass it. Write the tree you expect instead.'])
    assert.equal(testNamed(refused, 'an empty snapshot is refused').failure?.message, 'toMatchAriaSnapshot() got an empty snapshot, so the check proves nothing. Write the tree you expect, or the name of its baseline.')
  })
})

const spec = `import { expect, test } from '@playwright/test'

test('a snapshot matches in a Playwright file', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByRole('main')).toMatchAriaSnapshot(\`
    - main:
      - heading "Checkout" [level=2]
      - paragraph: Order 4821
      - button /Pay/
  \`, { timeout: 3000 })
})

test("Playwright's options-first form is refused", async ({ page }) => {
  await page.goto('/')
  await expect(page.getByRole('main')).toMatchAriaSnapshot({ name: 'main.aria.yml' })
})
`

test('a Playwright file matches an ARIA snapshot, and the options-first form is refused with one sentence', async (t) => {
  const { url } = await servePages(t, pages)
  const root = await scratchFolder(t, 'retest-playwright-')
  await writeFiles(root, { 'tests/aria.spec.ts': spec })
  const output = join(await scratchFolder(t), 'run')
  const finished = await runCli(t, ['run', '--playwright', '--browser', browserPath(), '--base-url', url, '--no-agent', '--output', output], { cwd: root })
  assert.equal(finished.exit.code, 1, `${finished.stdout}\n${finished.stderr}`)
  const result = readResult(readFileSync(join(output, resultFile), 'utf8'))
  const [matched, refused] = result.files.flatMap((each) => each.tests)
  assert.equal(matched?.status, 'passed', JSON.stringify(matched?.failure))
  assert.equal(refused?.failure?.class, 'usage')
  assert.equal(refused?.failure?.message, "toMatchAriaSnapshot() takes the tree or the name of its baseline first, and options after it, such as toMatchAriaSnapshot('checkout', { timeout: 5000 }), received { name: 'main.aria.yml' }.")
})
