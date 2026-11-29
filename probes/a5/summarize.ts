import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

// Joins every result file under a folder into one Markdown page: one table per probe, a row per measurement and a
// column per system and engine. Usage: node summarize.ts <folder>

type Result = { probe: string; system: string; engine: string; playwright: string; browserVersion: string; node: string; cells: Record<string, unknown> }

function files(folder: string): string[] {
  const found: string[] = []
  for (const entry of readdirSync(folder)) {
    const path = join(folder, entry)
    if (statSync(path).isDirectory()) found.push(...files(path))
    else if (entry.endsWith('.json')) found.push(path)
  }
  return found
}

const systems = ['linux', 'macos', 'windows']
const engines = ['chromium', 'firefox', 'webkit', 'electron']
const results = files(process.argv[2] ?? 'results').map((path) => JSON.parse(readFileSync(path, 'utf8')) as Result)
const byProbe = new Map<string, Result[]>()
for (const result of results) byProbe.set(result.probe, [...(byProbe.get(result.probe) ?? []), result])

const cell = (value: unknown): string => String(value ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
const lines: string[] = ['# Probe results', '']
for (const [probe, list] of [...byProbe.entries()].sort()) {
  list.sort((a, b) => systems.indexOf(a.system) - systems.indexOf(b.system) || engines.indexOf(a.engine) - engines.indexOf(b.engine))
  lines.push(`## ${probe}`, '')
  lines.push(`Playwright ${list[0]?.playwright ?? '?'}, Node ${list[0]?.node ?? '?'}. Browsers: ${list.map((result) => `${result.system}/${result.engine} ${result.browserVersion || '?'}`).join(', ')}.`, '')
  const keys: string[] = []
  for (const result of list) for (const key of Object.keys(result.cells)) if (!keys.includes(key)) keys.push(key)
  lines.push(`| measurement | ${list.map((result) => `${result.system} ${result.engine}`).join(' | ')} |`)
  lines.push(`| --- | ${list.map(() => '---').join(' | ')} |`)
  for (const key of keys) lines.push(`| ${key} | ${list.map((result) => (key in result.cells ? cell(result.cells[key]) : '(not reached)')).join(' | ')} |`)
  lines.push('')
}
process.stdout.write(`${lines.join('\n')}\n`)
