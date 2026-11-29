// Joins the results of every system and engine into report.md and errors.md. Reads only files; starts no browser.
//
// Usage: node src/report.ts <folder holding one folder per system and engine>

import type { CaseResult, Engine, InputMessage } from './types.ts'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { callLog } from './call-log.ts'
import { readInputState } from './rule.ts'
import { ACTIONS, ENGINES } from './types.ts'

const SYSTEMS = ['linux', 'macos', 'windows']

type Cell = { system: string; engine: Engine; folder: string }

function cells(root: string): Cell[] {
  const found: Cell[] = []
  const walk = (folder: string, depth: number) => {
    for (const name of readdirSync(folder, { withFileTypes: true })) {
      if (!name.isDirectory()) continue
      const path = join(folder, name.name)
      const match = /^(linux|macos|windows)-(chromium|firefox|webkit)$/.exec(name.name)
      if (match) found.push({ system: match[1] ?? '', engine: (match[2] ?? 'chromium') as Engine, folder: path })
      else if (depth < 3) walk(path, depth + 1)
    }
  }
  walk(root, 0)
  return found
}

function readJson<T>(path: string): T | undefined {
  return existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as T) : undefined
}

export type Truth = { written: number; answered: number; heard: string[]; kind: 'nothing' | 'written, not heard' | 'heard' }

export function truthOf(result: CaseResult): Truth {
  const input: InputMessage[] = result.input ?? []
  const heard = [...new Set(result.heard.filter((event) => event.listener === 'window-early' && event.trusted).map((event) => event.type))]
  const written = input.length
  const answered = input.filter((message) => message.answered).length
  const kind = heard.length > 0 ? 'heard' : written > 0 ? 'written, not heard' : 'nothing'
  return { written, answered, heard, kind }
}

function errorKind(result: CaseResult): string {
  if (!result.error) return result.notes.some((note) => note.startsWith('the case did not finish')) ? 'did not run' : 'resolved'
  const first = result.error.firstLine.replace(/^[a-zA-Z]+\.[a-zA-Z]+: /, '')
  return `${result.error.constructorName}: ${first.slice(0, 90)}`
}

function verdict(result: CaseResult): string {
  const reading = readInputState(result.spec.action, result.error)
  const truth = truthOf(result)
  const mark = reading.state === 'not_sent' && truth.kind !== 'nothing' ? 'WRONG' : reading.state !== 'not_sent' && truth.kind === 'nothing' ? 'cautious' : 'right'
  return `${reading.state} (${mark})`
}

function cellText(result: CaseResult | undefined): string {
  if (!result) return 'no result'
  const truth = truthOf(result)
  const fired = result.trigger.kind !== 'none' ? ` · trigger ${result.trigger.fired ? `on ${result.trigger.firedOnEvent ?? 'timer'}` : 'did not fire'}` : ''
  return `${errorKind(result)} · rule ${verdict(result)} · ${truth.written} written, ${truth.answered} answered · heard ${truth.heard.join(' ') || 'nothing'}${fired}`
}

function escape(text: string): string {
  return text.replaceAll('|', '\\|').replaceAll('\n', ' ')
}

function main(): void {
  const root = process.argv[2]
  if (!root) throw new Error('usage: node src/report.ts <results folder>')
  const all = cells(root)
  const byCell = new Map<string, CaseResult[]>()
  for (const cell of all) byCell.set(`${cell.system}-${cell.engine}`, readJson<CaseResult[]>(join(cell.folder, 'cases.json')) ?? [])
  const find = (system: string, engine: Engine, action: string, stage: string) => byCell.get(`${system}-${engine}`)?.find((result) => result.spec.action === action && result.spec.stage === stage)

  const report: string[] = ['# Probe A2 and A4, joined', '']
  report.push('## Cells', '', '| Cell | Playwright | Browser | Cases |', '| --- | --- | --- | --- |')
  for (const cell of all) {
    const meta = readJson<{ playwright: string; release: string }>(join(cell.folder, 'meta.json'))
    const results = byCell.get(`${cell.system}-${cell.engine}`) ?? []
    report.push(`| ${cell.system}-${cell.engine} | ${meta?.playwright ?? '?'} | ${results.find((result) => result.browserVersion)?.browserVersion ?? '?'} | ${results.length} |`)
  }

  const wrong: string[] = []
  report.push('', '## A2: each action, each stage', '')
  for (const action of ACTIONS) {
    report.push(`### ${action}`, '', '| Stage | Engine | Linux | macOS | Windows |', '| --- | --- | --- | --- | --- |')
    const stages = new Set<string>()
    for (const results of byCell.values()) for (const result of results) if (result.spec.action === action) stages.add(result.spec.stage)
    for (const stage of stages) {
      for (const engine of ENGINES) {
        const row = SYSTEMS.map((system) => find(system, engine, action, stage))
        if (row.every((result) => result === undefined)) continue
        for (const [index, result] of row.entries()) if (result && verdict(result).includes('WRONG')) wrong.push(`${SYSTEMS[index]}-${engine} ${action} ${stage}: ${cellText(result)}`)
        report.push(`| ${stage} | ${engine} | ${row.map((result) => escape(cellText(result))).join(' | ')} |`)
      }
    }
    report.push('')
  }
  report.push('## A2: where the rule says "not sent" and input went', '', ...(wrong.length ? wrong.map((line) => `- ${line}`) : ['None.']), '')

  report.push('## A2: swallowed presses and trial runs', '', '| Case | Cell | Input written (type) | window-early heard | window-late heard | element heard | after |', '| --- | --- | --- | --- | --- | --- | --- |')
  for (const [cell, results] of byCell) {
    for (const result of results) {
      if (!['swallow-move', 'swallow-down', 'trial', 'replaced', 'replaced-reset'].includes(result.spec.stage)) continue
      const by = (listener: string) => result.heard.filter((event) => event.listener === listener).map((event) => `${event.type}@${event.target}`).join(' ')
      const written = (result.input ?? []).map((message) => message.type ?? message.method).join(' ')
      report.push(`| ${result.spec.action} ${result.spec.stage} | ${cell} | ${escape(written)} | ${escape(by('window-early'))} | ${escape(by('window-late'))} | ${escape(by('element'))} | ${escape(JSON.stringify(result.afterState))} |`)
    }
  }

  report.push('', '## Facts of part 5', '')
  for (const cell of all) {
    const facts = readJson<{ facts: { fact: string; check: string; outcome: unknown }[] }>(join(cell.folder, 'facts.json'))
    report.push(`### ${cell.system}-${cell.engine}`, '')
    for (const fact of facts?.facts ?? []) report.push(`- fact ${fact.fact}, ${fact.check}: \`${escape(JSON.stringify(fact.outcome))}\``)
    report.push('')
  }

  report.push('## A4: popups', '')
  for (const engine of ENGINES) {
    const rows = new Map<string, Map<string, string>>()
    for (const system of SYSTEMS) {
      const cell = all.find((entry) => entry.system === system && entry.engine === engine)
      if (!cell) continue
      const popups = readJson<{ results: { config: string; failed?: string; disablePopupBlockingSwitch?: boolean; scenarios?: Record<string, unknown>[]; sideChecks?: Record<string, unknown> }[] }>(join(cell.folder, 'popups.json'))
      for (const config of popups?.results ?? []) {
        for (const scenario of config.scenarios ?? []) {
          const key = `${config.config} | ${String(scenario.scenario)}`
          const opens = Array.isArray(scenario.pageSaw) ? scenario.pageSaw : []
          const open = opens[0] as { opened?: boolean; active?: boolean } | undefined
          const popupEvents = Array.isArray(scenario.popupEvents) ? scenario.popupEvents.length : 0
          const windowOpen = Array.isArray(scenario.windowOpen) ? scenario.windowOpen.map((event) => `userGesture ${String(Reflect.get(event as object, 'userGesture'))}`).join(' ') : ''
          const text = scenario.failed ? `failed: ${String(scenario.failed)}` : `${open ? (open.opened ? 'opened' : 'blocked') : 'no open seen'} (activation ${String(open?.active)}), popup events ${popupEvents}, document asked ${String(scenario.documentRequests)}${windowOpen ? `, Page.windowOpen ${windowOpen}` : ''}`
          const row = rows.get(key) ?? new Map<string, string>()
          row.set(system, text)
          rows.set(key, row)
        }
        const sideKey = `${config.config} | side checks${config.disablePopupBlockingSwitch === undefined ? '' : `, --disable-popup-blocking on the command line: ${String(config.disablePopupBlockingSwitch)}`}`
        const row = rows.get(sideKey) ?? new Map<string, string>()
        row.set(system, config.failed ? `failed: ${config.failed}` : JSON.stringify(config.sideChecks))
        rows.set(sideKey, row)
      }
    }
    report.push(`### ${engine}`, '', '| Launch, scenario | Linux | macOS | Windows |', '| --- | --- | --- | --- |')
    for (const [key, row] of rows) report.push(`| ${escape(key)} | ${SYSTEMS.map((system) => escape(row.get(system) ?? '')).join(' | ')} |`)
    report.push('')
  }

  report.push('## Pin test', '', '| Cell | Checks | Failed |', '| --- | --- | --- |')
  for (const cell of all) {
    const pin = readJson<{ version: string; checks: { name: string; pass: boolean; detail: string }[] }>(join(cell.folder, 'pin.json'))
    if (!pin) {
      report.push(`| ${cell.system}-${cell.engine} | no result | |`)
      continue
    }
    const failed = pin.checks.filter((check) => !check.pass)
    report.push(`| ${cell.system}-${cell.engine} (${pin.version}) | ${pin.checks.length} | ${escape(failed.map((check) => `${check.name}: ${check.detail}`).join('; ') || 'none')} |`)
  }
  writeFileSync(join(root, 'report.md'), `${report.join('\n')}\n`)

  const errors: string[] = ['# Probe A2: what Playwright said, word for word', '']
  for (const action of ACTIONS) {
    errors.push(`## ${action}`, '')
    for (const [cell, results] of byCell) {
      for (const result of results) {
        if (result.spec.action !== action || !result.error) continue
        errors.push(`### ${action} ${result.spec.stage}, ${cell}`, '', `${result.error.constructorName} (name ${result.error.name}, TimeoutError ${result.error.isTimeoutError}, own fields ${result.error.ownKeys.join(', ')})`, '', '```', result.error.message.replace(/\u001b\[[0-9;]*m/g, ''), '```', '', `Plain call log: ${callLog(result.error).join(' / ')}`, '')
      }
    }
  }
  writeFileSync(join(root, 'errors.md'), `${errors.join('\n')}\n`)
  process.stdout.write(`${report.join('\n')}\n`)
}

main()
