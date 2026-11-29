// Runs every probe for one engine on this machine, one child process at a time, and writes the results under
// results/<system>-<engine>/. The workflow runs it once per system and engine.
//
// Usage: node src/main.ts <engine> [case filter as a regular expression]

import type { CaseResult, CaseSpec, Engine } from './types.ts'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { arch, release } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { browserProcesses, killNow, listProcesses } from './processes.ts'
import { readInputMessages } from './protocol-log.ts'
import { ACTIONS, ENGINES, FAILURE_STAGES, INTERCEPTED_ACTIONS, TRIAL_ACTIONS } from './types.ts'

const root = dirname(dirname(fileURLToPath(import.meta.url)))

function systemLabel(): string {
  if (process.platform === 'darwin') return 'macos'
  if (process.platform === 'win32') return 'windows'
  return process.platform
}

function caseList(engine: Engine): CaseSpec[] {
  const cases: CaseSpec[] = []
  for (const action of ACTIONS) for (const stage of FAILURE_STAGES) cases.push({ engine, action, stage })
  cases.push({ engine, action: 'dragTo', stage: 'blocked-source' })
  for (const action of INTERCEPTED_ACTIONS) {
    if (action !== 'tap') cases.push({ engine, action, stage: 'swallow-move' })
    if (action !== 'hover') cases.push({ engine, action, stage: 'swallow-down' })
  }
  for (const action of TRIAL_ACTIONS) cases.push({ engine, action, stage: 'trial' })
  cases.push({ engine, action: 'check', stage: 'replaced' }, { engine, action: 'check', stage: 'replaced-reset' })
  return cases
}

type ChildOutcome = { code: number | null; timedOut: boolean; output: string }

function runChild(args: string[], env: NodeJS.ProcessEnv, timeoutMs: number): Promise<ChildOutcome> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    const keep = (chunk: Buffer) => {
      output = (output + chunk.toString('utf8')).slice(-20_000)
    }
    child.stdout.on('data', keep)
    child.stderr.on('data', keep)
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
    }, timeoutMs)
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code, timedOut, output })
    })
  })
}

async function sweep(): Promise<string[]> {
  try {
    return killNow(browserProcesses(await listProcesses()))
  } catch (error) {
    return [`sweep failed: ${error instanceof Error ? error.message : String(error)}`]
  }
}

async function runCases(engine: Engine, out: string, filter: RegExp | undefined): Promise<CaseResult[]> {
  const protocolDir = join(out, 'protocol')
  const resultDir = join(out, 'cases')
  mkdirSync(protocolDir, { recursive: true })
  mkdirSync(resultDir, { recursive: true })
  const upload = join(out, 'upload.txt')
  writeFileSync(upload, 'a file the probe uploads\n')
  const results: CaseResult[] = []
  for (const spec of caseList(engine)) {
    const id = `${spec.engine}-${spec.action}-${spec.stage}`
    if (filter && !filter.test(id)) continue
    const resultFile = join(resultDir, `${id}.json`)
    const protocolFile = join(protocolDir, `${id}.log`)
    const env = { ...process.env, DEBUG: 'pw:protocol', DEBUG_FILE: protocolFile, MAX_LOG_LENGTH: '4000' }
    const started = Date.now()
    const outcome = await runChild(['src/case.ts', JSON.stringify(spec), resultFile, upload], env, 120_000)
    let result: CaseResult
    if (existsSync(resultFile)) result = JSON.parse(readFileSync(resultFile, 'utf8')) as CaseResult
    else {
      result = {
        spec,
        ok: false,
        elapsedMs: Date.now() - started,
        error: null,
        heard: [],
        heardSource: 'beacons',
        beacons: 0,
        lifecycle: [],
        trigger: { kind: 'none', when: 'none', fired: false, firedAt: null, firedOnEvent: null, detail: [] },
        afterState: null,
        options: {},
        browserVersion: '',
        notes: [`the case did not finish${outcome.timedOut ? ' within 120 s' : ''} (exit ${outcome.code}): ${outcome.output.slice(-2000)}`],
      }
    }
    if (outcome.timedOut || outcome.code !== 0) result.notes.push(...(await sweep()))
    const protocol = readInputMessages(protocolFile)
    result.input = protocol.messages
    result.protocolLines = protocol.lines
    results.push(result)
    writeFileSync(resultFile, JSON.stringify(result, null, 2))
    const sent = protocol.messages.length
    const answered = protocol.messages.filter((message) => message.answered).length
    const heard = result.heard.filter((event) => event.listener === 'window-early' && event.trusted).length
    const said = result.error ? `${result.error.constructorName}: ${result.error.firstLine.slice(0, 120)}` : 'done'
    process.stdout.write(`${id}: ${said} | input written ${sent}, answered ${answered} | page heard ${heard} trusted events${result.notes.length ? ` | ${result.notes.join('; ').slice(0, 200)}` : ''}\n`)
  }
  return results
}

async function main(): Promise<void> {
  const engine = process.argv[2] as Engine | undefined
  if (!engine || !ENGINES.includes(engine)) throw new Error(`usage: node src/main.ts <${ENGINES.join('|')}> [filter]`)
  const filterText = process.argv[3]
  const filter = filterText ? new RegExp(filterText) : undefined
  const out = join(root, 'results', `${systemLabel()}-${engine}`)
  mkdirSync(out, { recursive: true })
  const require = createRequire(import.meta.url)
  const playwrightVersion = (require('playwright/package.json') as { version: string }).version
  writeFileSync(join(out, 'meta.json'), JSON.stringify({ system: systemLabel(), release: release(), arch: arch(), node: process.version, playwright: playwrightVersion, engine }, null, 2))

  const cases = await runCases(engine, out, filter)
  writeFileSync(join(out, 'cases.json'), JSON.stringify(cases, null, 2))

  for (const probe of ['facts', 'popups']) {
    if (filter && !filter.test(probe)) continue
    const file = join(out, `${probe}.json`)
    const outcome = await runChild([`src/${probe}.ts`, engine, file], process.env, 20 * 60_000)
    process.stdout.write(`${probe}: exit ${outcome.code}${outcome.timedOut ? ' (timed out)' : ''}\n${outcome.output.slice(-6000)}\n`)
    if (outcome.timedOut || outcome.code !== 0) process.stdout.write(`${(await sweep()).join('\n')}\n`)
  }
}

await main()
