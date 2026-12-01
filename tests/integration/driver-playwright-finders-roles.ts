import type { TestContext } from 'node:test'
import type { OwnedBrowser, OwnedPage } from '../../src/browser/contract.ts'
import type { CommandResult } from '../../src/protocol/commands.ts'
import type { LocatorRecipe } from '../../src/protocol/locator.ts'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { launchPlaywright } from '../../src/driver/playwright/index.ts'
import { describeLocator } from '../../src/protocol/locator.ts'
import { defaultTimeouts } from '../../src/protocol/timeouts.ts'
import { browserPath, closeMs, scratchFolder, setupMs } from './browser-harness.ts'

// The role tables of firefox-roles and webkit-roles. Playwright computes roles and names with one engine of its own on
// every browser (SURFACE C-001), so the table holds Firefox or WebKit to what Playwright's Chromium answers, lookup by
// lookup, and never refuses one.

/** What one lookup answered: a count, or the class of the failure that refused it and its words. */
export type Answer = { readonly count: number } | { readonly failure: string; readonly message: string }

function answerOf(result: CommandResult): Answer {
  if (result.ok && result.kind === 'observe') return { count: result.observation.count }
  if (result.ok) return { failure: `unexpected ${result.kind}`, message: '' }
  return { failure: result.failure.class, message: result.failure.message }
}

/** One table: the pages, by their place, and the lookups of each. */
export type RoleTable = { readonly url: string; readonly pages: number; readonly lookups: (page: number) => readonly LocatorRecipe[]; readonly html: (page: number) => string }

/**
 * A lookup Playwright answers otherwise on another engine than on Chromium, because the page that engine builds differs,
 * by its page's place in the table and the lookup, and why, in one sentence; on the systems it names, or on every
 * system when it names none.
 */
export type EngineDifference = { readonly page: number; readonly lookup: string; readonly reason: string; readonly platforms?: readonly NodeJS.Platform[] }

async function opened(t: TestContext, browser: OwnedBrowser): Promise<OwnedPage> {
  t.after(() => browser.close(closeMs))
  const page = await browser.newPage({}, setupMs)
  t.after(() => page.dispose(closeMs))
  return page
}

/** Playwright's Chromium and Playwright's `engine`, each on a page of its own. */
async function twoBrowsers(t: TestContext, engine: 'firefox' | 'webkit'): Promise<{ chromium: OwnedPage; other: OwnedPage }> {
  const folder = await scratchFolder(t)
  const chromium = await opened(t, await launchPlaywright({ engine: 'chromium', executablePath: browserPath(), headless: true, logFile: join(folder, 'chromium.log') }, setupMs))
  const other = await opened(t, await launchPlaywright({ engine, headless: true, logFile: join(folder, `${engine}.log`) }, setupMs))
  return { chromium, other }
}

async function answersOn(page: OwnedPage, table: RoleTable): Promise<Answer[][]> {
  const answers: Answer[][] = []
  for (let index = 0; index < table.pages; index += 1) {
    const opening = await page.execute({ kind: 'goto', url: `${table.url}?case=${index}` }, defaultTimeouts.navigation)
    assert.ok(opening.ok, `case ${index}: ${JSON.stringify(opening)}`)
    answers.push(await Promise.all(table.lookups(index).map(async (locator) => answerOf(await page.execute({ kind: 'observe', locator }, 10_000)))))
  }
  return answers
}

/**
 * Every lookup of every page of `table`: `engine` answers each as Playwright's Chromium does, and refuses none, but for
 * the differences declared for this system.
 */
export async function playwrightRoleTable(t: TestContext, engine: 'firefox' | 'webkit', table: RoleTable, everySystem: readonly EngineDifference[]): Promise<void> {
  const differences = everySystem.filter((difference) => difference.platforms === undefined || difference.platforms.includes(process.platform))
  const { chromium, other } = await twoBrowsers(t, engine)
  const onChromium = await answersOn(chromium, table)
  const onOther = await answersOn(other, table)
  const apart: string[] = []
  const declared = new Set(differences.map((difference) => `${difference.page} ${difference.lookup}`))
  let lookups = 0
  for (let index = 0; index < table.pages; index += 1) {
    for (const [at, locator] of table.lookups(index).entries()) {
      lookups += 1
      const where = `case ${index} ${JSON.stringify(table.html(index).slice(0, 70))} ${describeLocator(locator)}`
      const chromiumAnswer = onChromium[index]?.[at]
      const otherAnswer = onOther[index]?.[at]
      assert.ok(chromiumAnswer !== undefined && 'count' in chromiumAnswer, `Playwright's Chromium answers ${where}: ${JSON.stringify(chromiumAnswer)}`)
      const alike = otherAnswer !== undefined && 'count' in otherAnswer && otherAnswer.count === chromiumAnswer.count
      if (alike === declared.has(`${index} ${describeLocator(locator)}`)) apart.push(`${where}: Chromium ${chromiumAnswer.count}, ${engine} ${JSON.stringify(otherAnswer)}${alike ? ', declared as a difference' : ''}`)
    }
  }
  t.diagnostic(`${lookups} lookups in ${table.pages} pages: ${differences.length} answered otherwise on ${engine} than on Playwright's Chromium as declared`)
  for (const difference of differences) t.diagnostic(`${engine} case ${difference.page} ${difference.lookup}: ${difference.reason}`)
  assert.deepEqual(apart, [])
}

/** A lookup of the fixed contracts, and what it finds. */
export type Contract = { readonly locator: LocatorRecipe; readonly text?: string; readonly value?: string }

/**
 * The fixed contracts: each lookup finds its element on `engine`, and each lookup of the refused set is answered, as
 * Playwright's Chromium answers it (C-001).
 */
export async function playwrightContracts(t: TestContext, engine: 'firefox' | 'webkit', page: { readonly url: string; readonly refusedAt: string }, supported: readonly Contract[], refused: readonly LocatorRecipe[]): Promise<void> {
  const { chromium, other } = await twoBrowsers(t, engine)
  for (const browser of [chromium, other]) {
    assert.ok((await browser.execute({ kind: 'goto', url: page.url }, defaultTimeouts.navigation)).ok)
    for (const row of supported) {
      const result = await browser.execute({ kind: 'observe', locator: row.locator }, 10_000)
      assert.ok(result.ok && result.kind === 'observe', `${describeLocator(row.locator)}: ${JSON.stringify(result)}`)
      assert.equal(result.observation.count, 1, describeLocator(row.locator))
      if (row.text !== undefined) assert.equal(result.observation.text, row.text, describeLocator(row.locator))
      if (row.value !== undefined) assert.equal(result.observation.value, row.value, describeLocator(row.locator))
    }
  }
  const counts: number[][] = []
  for (const browser of [chromium, other]) {
    assert.ok((await browser.execute({ kind: 'goto', url: page.refusedAt }, defaultTimeouts.navigation)).ok)
    const seen: number[] = []
    for (const locator of refused) {
      const result = await browser.execute({ kind: 'observe', locator }, 10_000)
      assert.ok(result.ok && result.kind === 'observe', `${describeLocator(locator)} is answered on the Playwright driver: ${JSON.stringify(result)}`)
      seen.push(result.observation.count)
    }
    counts.push(seen)
  }
  assert.deepEqual(counts[1], counts[0], `${engine} answers each lookup its old driver refused as Playwright's Chromium does`)
}
