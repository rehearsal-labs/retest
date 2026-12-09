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
// A token Playwright writes escaped in double quotes, and a note whose line break and double space it joins.
const token = 'x: "y" \\ z'
const note = 'line one\nline  two'
const pages = {
  '/': '<main><h2>Checkout</h2><p>Order 4821</p><button>Pay $49</button></main>',
  '/late': `<main><h2>Checkout</h2><p>Order 4821</p></main><script>setTimeout(() => document.querySelector('main').insertAdjacentHTML('beforeend', '<button>Pay $49</button>'), 600)</script>`,
  '/changed': '<main><h2>Checkout</h2><p>Order 4821</p><button>Pay $59</button></main>',
  '/form': `<main><label>Email <input id="email"></label><label>Password <input id="password" type="password"></label><label>PIN <input id="pin" type="password" role="searchbox"></label>
<label>Token <input id="token"></label><label>Note <textarea id="note"></textarea></label><p id="account"></p></main>
<script>document.getElementById('email').addEventListener('input', (event) => { document.getElementById('account').textContent = 'Account ' + event.target.value })</script>`,
  '/shop': '<main><h2>Order #12</h2><p>Total: $49</p><a href="/c++/ref">Guide</a></main>',
  '/rows': `<ul>${Array.from({ length: 5000 }, (_, index) => `<li>Row ${index}</li>`).join('')}</ul>`,
  '/empty': '<div data-testid="empty"></div>',
  // 150 items, past 4,096 characters, with item 140 changed.
  '/long': `<ul>${Array.from({ length: 150 }, (_, index) => `<li>Item number ${index} of the long list${index === 140 ? ', changed' : ''}</li>`).join('')}</ul>`,
}

const tree = ['- main:', '  - heading "Checkout" [level=2]', '  - paragraph: Order 4821', '  - button "Pay $49"']

const tests = `import { expect, secret, test, type Page } from 'retest'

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

async function fillForm(web: Page): Promise<void> {
  await web.goto('/form')
  await web.getByLabel('Email').fill(secret('email'))
  await web.getByLabel('Password').fill('typed-in-plain')
  await web.getByLabel('PIN').fill('pin-in-plain')
  await web.getByLabel('Token').fill(secret('token'))
  await web.getByLabel('Note').fill(secret('note'))
  await expect(web.getByText(/^Account /)).toBeVisible()
}

test('a typed secret matches its baseline by name', { apps: ['web'] }, async ({ web }) => {
  await fillForm(web)
  await expect(web.getByRole('main')).toMatchAriaSnapshot('form')
})

test('a typed secret stays hidden in a diff', { apps: ['web'] }, async ({ web }) => {
  await fillForm(web)
  await expect(web.getByRole('main')).toMatchAriaSnapshot('- main', { timeout: 1000 })
})

test('a long tree fails with its difference shown', { apps: ['web'] }, async ({ web }) => {
  await web.goto('/long')
  const items = Array.from({ length: 150 }, (_, index) => '  - listitem: Item number ' + index + ' of the long list')
  await expect(web.getByRole('list')).toMatchAriaSnapshot(['- list:', ...items].join('\\n'), { timeout: 1000 })
})

test('a name Playwright single-quotes and a text match by their patterns, beside a copied url line', { apps: ['web'] }, async ({ web }) => {
  await web.goto('/shop')
  await expect(web.getByRole('main')).toMatchAriaSnapshot(\`
    - main:
      - heading /Order #\\\\d+/ [level=2]
      - paragraph: /Total: \\\\$\\\\d+/
      - link "Guide":
        - /url: /c++/ref
  \`)
})

test('a soft check with a missing baseline lets the test go on', { apps: ['web'] }, async ({ web }) => {
  await web.goto('/')
  await expect.soft(web).toMatchAriaSnapshot('missing')
  await expect(web.getByRole('button')).toHaveText('Pay $49')
})

test('baselines with a byte order mark and Windows line endings match', { apps: ['web'] }, async ({ web }) => {
  await web.goto('/')
  await expect(web.getByRole('main')).toMatchAriaSnapshot('marked')
  await expect(web.getByRole('main')).toMatchAriaSnapshot('windows')
})

test('a tree of 5,000 rows matches', { apps: ['web'] }, async ({ web }) => {
  await web.goto('/rows')
  const rows = Array.from({ length: 5000 }, (_, index) => '  - listitem: Row ' + index)
  await expect(web.getByRole('list')).toMatchAriaSnapshot(['- list:', ...rows].join('\\n'))
})

test('an empty tree writes no baseline', { apps: ['web'] }, async ({ web }) => {
  await web.goto('/empty')
  await expect(web.getByTestId('empty')).toMatchAriaSnapshot('empty')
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
    return writeProject(t, { 'retest.config.ts': configSource(`{ apps: { web: ${web} }, secrets: { email: env('RETEST_ARIA_EMAIL'), token: env('RETEST_ARIA_TOKEN'), note: env('RETEST_ARIA_NOTE') } }`), [file]: tests })
  }

  function run(t: TestContext, root: string, grep: string, more: { args?: string[]; reporter?: 'human' | 'agent' } = {}): Promise<FinishedRun> {
    return runProject(t, root, { timeouts, args: ['--grep', grep, ...(more.args ?? [])], env: { RETEST_ARIA_EMAIL: email, RETEST_ARIA_TOKEN: token, RETEST_ARIA_NOTE: note }, ...(more.reporter === undefined ? {} : { reporter: more.reporter }) })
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

    const updated = await run(t, root, 'the page matches its baseline', { args: ['--update-snapshots'], reporter: 'agent' })
    assert.equal(updated.exit.code, 0, updated.stdout + updated.stderr)
    assert.match(updated.stdout, /^baselines: 1 written by --update-snapshots$/m)
    const inline = await run(t, root, '/fails with a line diff|writes no baseline/', { args: ['--update-snapshots'] })
    assert.equal(failed(inline, 'an inline snapshot fails with a line diff').failure.class, 'check_failed', '--update-snapshots still compares an inline snapshot')
    const empty = testNamed(inline, 'an empty tree writes no baseline').failure
    assert.deepEqual([empty?.class, empty?.message], ['usage', 'The ARIA tree is empty, so Retest wrote no baseline at tests/__snapshots__/aria.retest.ts/empty.aria.yml. An empty tree proves nothing: check an element that holds something.'])
    assert.equal(existsSync(join(root, 'tests/__snapshots__/aria.retest.ts/empty.aria.yml')), false)
    assert.equal(eventsOf(inline.events, 'baseline.written').length, 0)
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
    const fields = ['- text: Email', '- textbox "Email": {{email}}', '- text: Password', '- textbox "Password": •••', '- text: PIN', '- searchbox "PIN": •••', '- text: Token', '- textbox "Token": "{{token}}"', '- text: Note', '- textbox "Note": {{note}}']
    assert.equal(saved, `- main:\n${[...fields, '- paragraph: Account {{email}}'].map((line) => `  ${line}\n`).join('')}`, 'a password field of any role shows no value')

    const compared = await run(t, root, '/by name|hidden in a diff/', { reporter: 'agent' })
    assert.equal(compared.exit.code, 1, compared.stderr)
    assert.match(compared.stdout, /\+ {3}- paragraph: Account \{\{email\}\}/)
    assert.match(compared.stdout, /\+ {3}- textbox "Token": "\{\{token\}\}"\n/)
    // Each value as typed, and as Playwright writes it in a tree: escaped in double quotes, or its whitespace joined.
    const values = [email, 'typed-in-plain', 'pin-in-plain', token, JSON.stringify(token).slice(1, -1), note, 'line one line two']
    for (const text of [compared.stdout, readFileSync(join(compared.output, 'events.jsonl'), 'utf8'), saved]) {
      for (const value of values) assert.ok(!text.includes(value), `no tree, diff or record holds ${JSON.stringify(value)}`)
    }
  })

  test('a long tree that fails shows its difference, past line 40 and past 4,096 characters, in every report', async (t) => {
    const root = await project(t)
    const name = 'a long tree fails with its difference shown'
    const item = '- listitem: Item number 140 of the long list'
    const agent = await run(t, root, 'difference shown', { reporter: 'agent' })
    assert.equal(agent.exit.code, 1, agent.stderr)
    const recorded = failed(agent, name)
    assert.ok(recorded.expected !== null && recorded.expected.length > 4096 && !recorded.expected.truncated && recorded.actual?.truncated === false, 'both trees are recorded whole')
    assert.match(agent.stdout, new RegExp(`\\n {2}… 138 lines before\\n(?: {6}.*\\n){3} {2}- {3}${item}\\n {2}\\+ {3}${item}, changed\\n`))
    const human = await run(t, root, 'difference shown', { reporter: 'human' })
    assert.match(human.stdout, new RegExp(`\\n\\s+- {3}${item}\\n\\s+\\+ {3}${item}, changed\\n`))
    const reported = await runCli(t, ['report', human.output])
    assert.equal(reported.exit.code, 0, reported.stderr)
    const report = readFileSync(join(human.output, 'report.html'), 'utf8')
    assert.ok(report.includes(`<div class="diff-expected">−   ${item}</div><div class="diff-received">+   ${item}, changed</div>`), 'the report shows the lines that differ')
  })

  test('.not and an empty snapshot are refused', async (t) => {
    const root = await project(t)
    const refused = await run(t, root, '/is refused|are refused/')
    assert.equal(refused.exit.code, 1, refused.stderr)
    assert.deepEqual([testNamed(refused, '.not is refused').failure?.class, testNamed(refused, '.not is refused').failure?.message], ['usage', 'toMatchAriaSnapshot has no .not, since a tree that differs in any line would pass it. Write the tree you expect instead.'])
    const empty = testNamed(refused, 'an empty snapshot is refused').failure
    assert.deepEqual([empty?.class, empty?.message], ['usage', 'toMatchAriaSnapshot() got an empty snapshot, so the check proves nothing. Write the tree you expect, or the name of its baseline.'])
  })

  test('patterns read a name Playwright single-quotes and a text, a copied url line is no pattern, a soft missing baseline goes on, and a baseline file may have a byte order mark or Windows line endings', async (t) => {
    const root = await project(t)
    const snapshots = 'tests/__snapshots__/aria.retest.ts'
    await writeFiles(root, { [`${snapshots}/marked.aria.yml`]: `\uFEFF${tree.join('\n')}\n`, [`${snapshots}/windows.aria.yml`]: `${tree.join('\r\n')}\r\n` })
    const finished = await run(t, root, '/by their patterns|lets the test go on|Windows line endings/')
    assert.equal(finished.exit.code, 1, finished.stdout + finished.stderr)
    for (const name of ['a name Playwright single-quotes and a text match by their patterns, beside a copied url line', 'baselines with a byte order mark and Windows line endings match']) {
      assert.equal(testNamed(finished, name).status, 'passed', JSON.stringify(testNamed(finished, name).failure))
    }
    const soft = testNamed(finished, 'a soft check with a missing baseline lets the test go on')
    assert.deepEqual([soft.status, soft.failure?.class], ['failed', 'check_failed'])
    assert.ok(eventsOf(finished.events, 'assertion.passed').some((event) => event.testId === soft.testId && event.matcher === 'toHaveText'), 'the test went on to its next check')
  })

  test('a tree of 5,000 rows is read and matched within the check\'s own time', async (t) => {
    const root = await project(t)
    const finished = await run(t, root, '5,000 rows')
    assert.equal(finished.exit.code, 0, finished.stdout + finished.stderr)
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
