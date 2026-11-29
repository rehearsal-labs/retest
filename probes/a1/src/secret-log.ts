// What Playwright writes when a typed secret's action fails, and what `DEBUG` prints while it types. Each case runs in
// a process of its own, since Playwright reads `DEBUG` once, when it loads. The made-up secret comes in the
// environment, never on a command line.

import type { BrowserType, Page } from 'playwright'
import { spawn } from 'node:child_process'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

export const secretCases = [
  'fill-passes',
  'fill-fails',
  'pressSequentially-passes',
  'pressSequentially-fails',
  'keyboard.type-passes',
  'keyboard.type-fails',
  'keyboard.insertText-passes',
  'keyboard.insertText-fails',
  'later-action-on-a-field-that-shows-its-value',
] as const

export type SecretCase = (typeof secretCases)[number]

export const debugSettings = ['', 'pw:api', 'pw:*'] as const

export type DebugSetting = (typeof debugSettings)[number]

/** Where the made-up value turned up, for one case and one `DEBUG`, with each line that held it, the value hidden. */
export type SecretLogResult = {
  case: SecretCase
  debug: DebugSetting
  failed: boolean
  inErrorMessage: boolean
  inErrorStack: boolean
  inErrorProperties: boolean
  /** The error's own properties, other than its message and stack, that held the value. */
  propertiesWithValue: string[]
  inDebugOutput: boolean
  lines: string[]
  error: string | null
}

const resultPrefix = 'RESULT '

const page = String.raw`<!doctype html>
<input id="a"><input id="disabled" disabled>
<div id="cover" style="position:fixed;inset:0;display:none"></div>
<script>
  // Some frameworks write what a field holds into its value attribute. Playwright's messages show attributes.
  const field = document.getElementById('a')
  field.addEventListener('input', () => field.setAttribute('value', field.value))
</script>`

async function closeSoon(target: Page, ms: number): Promise<void> {
  await delay(ms)
  await target.close()
}

async function act(target: Page, name: SecretCase, secret: string): Promise<void> {
  const field = target.locator('#a')
  switch (name) {
    case 'fill-passes':
      return field.fill(secret)
    case 'fill-fails':
      return target.locator('#disabled').fill(secret, { timeout: 600 })
    case 'pressSequentially-passes':
      return field.pressSequentially(secret)
    case 'pressSequentially-fails':
      await Promise.all([field.pressSequentially(secret, { delay: 100 }), closeSoon(target, 300)])
      return
    case 'keyboard.type-passes':
      await field.focus()
      return target.keyboard.type(secret)
    case 'keyboard.type-fails':
      await field.focus()
      await Promise.all([target.keyboard.type(secret, { delay: 100 }), closeSoon(target, 300)])
      return
    case 'keyboard.insertText-passes':
      await field.focus()
      return target.keyboard.insertText(secret)
    case 'keyboard.insertText-fails':
      await field.focus()
      await target.close()
      return target.keyboard.insertText(secret)
    case 'later-action-on-a-field-that-shows-its-value':
      await field.focus()
      await target.keyboard.insertText(secret)
      await target.evaluate("document.getElementById('cover').style.display = 'block'")
      return field.click({ timeout: 600 })
  }
}

function errorParts(error: unknown): { message: string; stack: string; properties: string } {
  if (!(error instanceof Error)) return { message: String(error), stack: '', properties: '' }
  const properties: Record<string, string> = {}
  for (const name of Object.getOwnPropertyNames(error)) {
    if (name === 'message' || name === 'stack') continue
    const value: unknown = Reflect.get(error, name)
    properties[name] = typeof value === 'string' ? value : String(JSON.stringify(value))
  }
  return { message: error.message, stack: error.stack ?? '', properties: JSON.stringify(properties) }
}

/** The child: runs one case on one engine and prints what the error held, as one line. */
async function child(engineName: string, name: SecretCase): Promise<void> {
  const secret = process.env['PROBE_SECRET']
  if (secret === undefined || secret.length < 8) throw new Error('PROBE_SECRET is not set.')
  const playwright = await import('playwright')
  const engines: Record<string, BrowserType> = { chromium: playwright.chromium, firefox: playwright.firefox, webkit: playwright.webkit }
  const engine = engines[engineName]
  if (engine === undefined) throw new Error(`Unknown engine ${engineName}.`)
  const browser = await engine.launch()
  try {
    const target = await (await browser.newContext()).newPage()
    await target.setContent(page)
    let parts = { message: '', stack: '', properties: '' }
    let failed = false
    try {
      await act(target, name, secret)
    } catch (error) {
      failed = true
      parts = errorParts(error)
    }
    process.stdout.write(`${resultPrefix}${JSON.stringify({ failed, ...parts })}\n`)
  } finally {
    await browser.close()
  }
}

function hiddenLines(text: string, secret: string): string[] {
  return text
    .split(/\r?\n/)
    .filter((line) => line.includes(secret))
    .map((line) => line.replaceAll(secret, '{{secret}}').slice(0, 300))
}

function readChildLine(stdout: string): { failed: boolean; message: string; stack: string; properties: string } | null {
  const line = stdout.split(/\r?\n/).find((candidate) => candidate.startsWith(resultPrefix))
  if (line === undefined) return null
  const value: unknown = JSON.parse(line.slice(resultPrefix.length))
  if (typeof value !== 'object' || value === null) return null
  const read = (name: string): string => {
    const field: unknown = Reflect.get(value, name)
    return typeof field === 'string' ? field : ''
  }
  return { failed: Reflect.get(value, 'failed') === true, message: read('message'), stack: read('stack'), properties: read('properties') }
}

/** The parent: runs every case under every `DEBUG` setting, and searches what each process wrote for the value. */
export async function measureSecretLogs(engineName: string, secret: string): Promise<SecretLogResult[]> {
  const results: SecretLogResult[] = []
  const script = fileURLToPath(import.meta.url)
  for (const debug of debugSettings) {
    for (const name of secretCases) {
      const environment: NodeJS.ProcessEnv = { ...process.env, PROBE_SECRET: secret, DEBUG: debug }
      if (debug === '') delete environment['DEBUG']
      const { stdout, stderr } = await new Promise<{ stdout: string; stderr: string }>((settle) => {
        const worker = spawn(process.execPath, [script, engineName, name], { env: environment, stdio: ['ignore', 'pipe', 'pipe'] })
        let out = ''
        let err = ''
        worker.stdout.setEncoding('utf8').on('data', (chunk: string) => (out += chunk))
        worker.stderr.setEncoding('utf8').on('data', (chunk: string) => (err += chunk))
        const timer = setTimeout(() => worker.kill(), 90_000)
        worker.on('close', () => {
          clearTimeout(timer)
          settle({ stdout: out, stderr: err })
        })
      })
      const parsed = readChildLine(stdout)
      const properties: unknown = parsed === null || parsed.properties === '' ? {} : JSON.parse(parsed.properties)
      const propertiesWithValue =
        typeof properties === 'object' && properties !== null
          ? Object.entries(properties).filter(([, value]) => typeof value === 'string' && value.includes(secret)).map(([key]) => key)
          : []
      const debugOutput = stderr + stdout.split(/\r?\n/).filter((line) => !line.startsWith(resultPrefix)).join('\n')
      results.push({
        case: name,
        debug,
        failed: parsed?.failed ?? false,
        inErrorMessage: parsed?.message.includes(secret) ?? false,
        inErrorStack: parsed?.stack.includes(secret) ?? false,
        inErrorProperties: parsed?.properties.includes(secret) ?? false,
        propertiesWithValue,
        inDebugOutput: debugOutput.includes(secret),
        lines: [
          ...hiddenLines(parsed?.message ?? '', secret).map((line) => `message: ${line}`),
          ...hiddenLines(debugOutput, secret).slice(0, 6).map((line) => `debug: ${line}`),
        ],
        error: parsed === null ? `the process printed no result: ${stderr.slice(-400).replaceAll(secret, '{{secret}}')}` : (parsed.message.split('\n')[0] ?? '').replaceAll(secret, '{{secret}}') || null,
      })
    }
  }
  return results
}

const [, entry, engineArgument, caseArgument] = process.argv
if (entry !== undefined && fileURLToPath(import.meta.url) === resolve(entry) && engineArgument !== undefined && caseArgument !== undefined) {
  const name = secretCases.find((candidate) => candidate === caseArgument)
  if (name === undefined) throw new Error(`Unknown case ${caseArgument}.`)
  await child(engineArgument, name)
}
