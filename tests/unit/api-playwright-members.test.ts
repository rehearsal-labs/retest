import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { AppContext, AppFrame, AppLocator, AppPage } from '../../src/api/app-page.ts'
import { leftOutMembers, leftOutMessage } from '../../src/api/left-out.ts'

// Every member Playwright gives a page, a locator, a frame locator and a browser context is one Retest builds or one it
// refuses by name, with what to use instead where Retest has something, never "x is not a function". The members are
// read from the type declarations of the Playwright Retest depends on, so a member a later release adds fails this
// test until Retest builds it or refuses it.

const declarations = readFileSync(join(dirname(createRequire(import.meta.url).resolve('playwright-core')), 'types', 'types.d.ts'), 'utf8')

// The members an interface declares at its top level, from the text of its declaration: each line at the interface's
// own depth that names a method or a property, comments left out.
function membersOf(name: string): string[] {
  const start = declarations.search(new RegExp(`^export interface ${name} \\{`, 'm'))
  assert.ok(start >= 0, `Playwright declares ${name}`)
  let depth = 0
  let end = declarations.indexOf('{', start)
  do {
    const character = declarations[end]
    if (character === '{') depth += 1
    if (character === '}') depth -= 1
    end += 1
  } while (depth > 0 && end < declarations.length)
  const body = declarations.slice(declarations.indexOf('{', start) + 1, end - 1).replace(/\/\*\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
  const members = new Set<string>()
  let level = 0
  for (const line of body.split('\n')) {
    const named = level === 0 ? /^\s*(\w+)\??\s*[(<:]/.exec(line)?.[1] : undefined
    if (named !== undefined) members.add(named)
    for (const character of line) {
      if (character === '{' || character === '(') level += 1
      if (character === '}' || character === ')') level -= 1
    }
  }
  return [...members].sort()
}

// What Retest's classes set on each object as it is made, which their prototypes do not hold: a page's keyboard.
const madeWithEach: Readonly<Record<string, readonly string[]>> = { Page: ['keyboard'] }

const owners = [
  ['Page', AppPage.prototype],
  ['Locator', AppLocator.prototype],
  ['FrameLocator', AppFrame.prototype],
  ['BrowserContext', AppContext.prototype],
] as const

for (const [name, prototype] of owners) {
  test(`every member of Playwright's ${name} is one Retest builds or refuses by name`, () => {
    const members = membersOf(name)
    assert.ok(members.length > 5, `the members of ${name} were read: ${members.join(', ')}`)
    const neither = members.filter((member) => !(member in prototype) && !(madeWithEach[name] ?? []).includes(member))
    assert.deepEqual(neither, [], `members of Playwright's ${name} Retest neither builds nor refuses`)
  })
}

test('a member a test might reach for says what to use instead', () => {
  const said = (owner: 'page' | 'locator' | 'context', name: string): string => {
    const member = leftOutMembers[owner].find((each) => each.name === name)
    assert.ok(member !== undefined, `${owner}.${name} is refused by name`)
    return leftOutMessage(owner, member)
  }
  assert.match(said('locator', 'isHidden'), /^locator\.isHidden\(\) is not in Retest\. Check it with expect\(locator\)\.toBeHidden\(\), or read isVisible\(\)\. Raw Playwright access has locator\.isHidden\(\)/)
  assert.match(said('page', 'waitForSelector'), /^page\.waitForSelector\(\) is not in Retest\. Wait for the element with expect\(locator\)\.toBeVisible\(\), or with locator\.waitFor\(\)\./)
  assert.match(said('page', 'click'), /^page\.click\(\) is not in Retest\. Find the element with a locator, such as page\.getByRole\(\), and call its click\(\)\./)
  assert.match(said('context', 'newPage'), /^context\.newPage\(\) is not in Retest\. Give the test a second app in retest\.config\.ts, or wait for a window the page opens with page\.popup\(\)\./)
})
