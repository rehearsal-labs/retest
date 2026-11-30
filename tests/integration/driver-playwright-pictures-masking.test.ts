import type { WebEngine } from '../../src/browser/contract.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadPlaywright } from '../../src/driver/playwright/library.ts'
import { browserPath } from '../support/test-browser.ts'
import { drivenByPlaywright } from './engines.ts'

// Lane D7, C-063: what "a field that masks what is typed" can be trusted to mean, measured on each engine and system the
// suite runs on. Two values of one length are typed into the same field, and the field masks when every picture of the
// page is the same for both, taken at once, after each key and up to 1.2 s later. Retest keeps a secret's frames only for
// an input of type `password`: this pins that every engine draws it as dots whatever style the page gives it, even
// `-webkit-text-security: none !important`. A text field styled with `-webkit-text-security: disc` draws dots too, and
// still counts as showing its text, since the page can drop the style at any moment and no read can tell.

const engines: readonly WebEngine[] = ['chromium', 'firefox', 'webkit']
const skip = drivenByPlaywright() ? false : 'lane D7 measures the engines the Playwright driver runs, and RETEST_DRIVER is not playwright'
const values = ['Secret123', 'Zq9Wm8Xk7'] as const

const fields: readonly { readonly name: string; readonly html: string; readonly masks: boolean }[] = [
  { name: 'a password input', html: '<input id="f" type="password">', masks: true },
  { name: 'a password input whose style says -webkit-text-security: none !important', html: '<style>#f{-webkit-text-security:none !important}</style><input id="f" type="password">', masks: true },
  { name: 'a password input with a monospace font, letter spacing and upper case', html: '<style>#f{font-family:monospace;letter-spacing:4px;text-transform:uppercase}</style><input id="f" type="password">', masks: true },
  { name: 'a password input in a shadow root', html: '<div id="h"></div><script>h.attachShadow({ mode: "open" }).innerHTML = \'<input id="f" type="password">\'</script>', masks: true },
  { name: 'a text input', html: '<input id="f">', masks: false },
  { name: 'a textarea', html: '<textarea id="f"></textarea>', masks: false },
]

for (const engine of engines) {
  test(`${engine}: a password input draws nothing of what is typed, whatever its style; a text input draws it`, { skip, timeout: 120_000 }, async (t) => {
    const library = await loadPlaywright()
    const browser = await library[engine].launch(engine === 'chromium' ? { executablePath: browserPath() } : {})
    t.after(() => browser.close())
    for (const field of fields) {
      for (const typing of ['all at once', 'key by key'] as const) {
        const pictures: Buffer[][] = []
        for (const typed of values) {
          const page = await browser.newPage({ viewport: { width: 320, height: 80 } })
          await page.setContent(`<!doctype html><body style="margin:8px">${field.html}</body>`)
          await page.locator('#f').focus()
          const taken: Buffer[] = []
          if (typing === 'all at once') await page.keyboard.insertText(typed)
          else for (const key of typed) {
            await page.keyboard.type(key)
            taken.push(await page.screenshot({ caret: 'hide' }))
          }
          for (const waitMs of [0, 50, 300, 1200]) {
            if (waitMs > 0) await page.waitForTimeout(waitMs)
            taken.push(await page.screenshot({ caret: 'hide' }))
          }
          pictures.push(taken)
          await page.close()
        }
        const [first = [], second = []] = pictures
        const same = first.map((picture, index) => second[index] !== undefined && picture.equals(second[index]))
        if (field.masks) assert.ok(same.every(Boolean), `${field.name}, typed ${typing}: every picture is the same for two values, ${JSON.stringify(same)}`)
        else assert.ok(same.every((equal) => !equal), `${field.name}, typed ${typing}: every picture differs for two values, ${JSON.stringify(same)}`)
      }
    }
    t.diagnostic(`${engine} ${browser.version()} on ${process.platform}: password inputs masked in every picture`)
  })
}

// Review finding 10: Edge draws its own button in a password field that has been typed into, and shows the text on a
// click on it or on Alt+F8, without changing the field's type. Measured where Edge's channel is installed, as on GitHub's
// Windows runner; Retest counts a password field on Edge's channels as one that shows its text whatever this finds.
test("msedge: Edge's own reveal shows a password field's text with its type unchanged", { skip, timeout: 120_000 }, async (t) => {
  const library = await loadPlaywright()
  let browser: Awaited<ReturnType<typeof library.chromium.launch>>
  try {
    browser = await library.chromium.launch({ channel: 'msedge' })
  } catch (error) {
    t.skip(`Edge's channel is not installed here: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`)
    return
  }
  t.after(() => browser.close())
  const pictures: Buffer[] = []
  let typeAfter = ''
  for (const typed of values) {
    const page = await browser.newPage({ viewport: { width: 320, height: 80 } })
    await page.setContent('<!doctype html><body style="margin:8px"><input id="f" type="password" style="width:280px">')
    await page.locator('#f').focus()
    await page.keyboard.insertText(typed)
    await page.keyboard.press('Alt+F8')
    await page.waitForTimeout(300)
    pictures.push(await page.screenshot({ caret: 'hide' }))
    typeAfter = await page.locator('#f').evaluate((element) => (element instanceof HTMLInputElement ? element.type : ''))
    await page.close()
  }
  const [first, second] = pictures
  const revealed = first !== undefined && second !== undefined && !first.equals(second)
  t.diagnostic(`Edge ${browser.version()} on ${process.platform}: after Alt+F8 the text ${revealed ? 'shows' : 'stays dots'}, and the field's type is ${typeAfter}`)
  assert.equal(typeAfter, 'password', "Edge's reveal leaves the field's type as it was, so no read of the type can see it")
})
