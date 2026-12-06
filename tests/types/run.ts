import { spawn } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  matchDiagnostics,
  parseDiagnostics,
  parseMarkers,
  type Diagnostic,
  type MalformedMarker,
  type Marker,
} from './diagnostics.ts'

const root = fileURLToPath(new URL('../../', import.meta.url))
const fixtures = fileURLToPath(new URL('fixtures/', import.meta.url))
const compilers = ['node_modules/typescript/bin/tsc', 'node_modules/typescript-7/bin/tsc']
// A registered config applies to its whole program, so each registration is a project of its own.
const projects = [
  relative(root, fileURLToPath(new URL('tsconfig.json', import.meta.url))),
  ...readdirSync(fixtures, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(fixtures, entry.name, 'tsconfig.json')))
    .map((entry) => relative(root, join(fixtures, entry.name, 'tsconfig.json'))),
]
const concurrency = 6

type CompilerResult = { readonly status: number | null; readonly stdout: string; readonly stderr: string }
type Job =
  | { readonly kind: 'version'; readonly compilerIndex: number; readonly compiler: string }
  | { readonly kind: 'project'; readonly compilerIndex: number; readonly compiler: string; readonly projectIndex: number; readonly project: string }

const { markers, malformed } = readMarkers()
let failed = malformed.length > 0
for (const marker of malformed) console.error(`malformed marker ${describe(marker)} ${marker.text}`)

const jobs: Job[] = compilers.flatMap((compiler, compilerIndex) => [
  { kind: 'version' as const, compilerIndex, compiler },
  ...projects.map((project, projectIndex) => ({ kind: 'project' as const, compilerIndex, compiler, projectIndex, project })),
])

const completed = await mapWithConcurrency(jobs, concurrency, async (job): Promise<CompilerResult> =>
  job.kind === 'version' ? runCompiler(job.compiler, ['--version']) : runCompiler(job.compiler, ['-p', job.project, '--pretty', 'false']),
)

const versions = new Array<string>(compilers.length)
const projectRuns: CompilerResult[][] = compilers.map(() => new Array<CompilerResult>(projects.length))
for (const [index, job] of jobs.entries()) {
  const result = completed[index]
  if (result === undefined) continue
  if (job.kind === 'version') versions[job.compilerIndex] = result.stdout.trim().replace(/^Version /, 'TypeScript ')
  else {
    const bucket = projectRuns[job.compilerIndex]
    if (bucket !== undefined) bucket[job.projectIndex] = result
  }
}

for (let compilerIndex = 0; compilerIndex < compilers.length; compilerIndex += 1) {
  const version = versions[compilerIndex] ?? ''
  const compilerProjects = projectRuns[compilerIndex] ?? []
  const runs = projects.map((project, projectIndex) => {
    const run = compilerProjects[projectIndex] ?? { status: null, stdout: '', stderr: '' }
    return { project, run, ...parseDiagnostics(run.stdout, (file) => resolve(root, file)) }
  })
  const diagnostics = runs.flatMap((entry) => entry.diagnostics)
  const { unexpected, unused } = matchDiagnostics(diagnostics, markers)
  const problems = [
    ...unexpected.map((diagnostic) => `unexpected ${describe(diagnostic)} ${diagnostic.code} ${diagnostic.message}`),
    ...unused.map((marker) => `unused ${describe(marker)} ${marker.code} ${marker.fragment}`),
    ...runs.flatMap(({ project, run, diagnostics: found, unread }) => [
      ...unread.map((line) => `unread output from ${project}: ${line}`),
      ...(run.stderr.trim() === '' ? [] : [`stderr from ${project}: ${run.stderr.trim()}`]),
      ...(run.status !== 0 && found.length === 0 ? [`${project} exited with ${run.status} and reported no errors`] : []),
    ]),
  ]
  if (problems.length === 0) {
    console.log(`${version}: ${diagnostics.length} expected errors matched ${markers.length} markers in ${projects.length} projects`)
    continue
  }
  failed = true
  console.error(`${version}:\n${problems.map((problem) => `  ${problem}`).join('\n')}`)
}

process.exitCode = failed ? 1 : 0

function readMarkers(): { markers: Marker[]; malformed: MalformedMarker[] } {
  const files = readdirSync(fixtures, { recursive: true, encoding: 'utf8' }).filter((file) => file.endsWith('.ts'))
  if (files.length === 0) throw new Error(`No fixtures found in ${fixtures}.`)
  const found = files.map((file) => parseMarkers(join(fixtures, file), readFileSync(join(fixtures, file), 'utf8')))
  return { markers: found.flatMap((entry) => entry.markers), malformed: found.flatMap((entry) => entry.malformed) }
}

async function mapWithConcurrency<T, R>(items: readonly T[], limit: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next
      next += 1
      const item = items[index]
      if (item === undefined) break
      results[index] = await worker(item)
    }
  })
  await Promise.all(workers)
  return results
}

function runCompiler(compiler: string, args: readonly string[]): Promise<CompilerResult> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [compiler, ...args], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk
    })
    child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
      stderr += chunk
    })
    child.on('error', rejectRun)
    child.on('close', (status, signal) => {
      if (signal !== null) {
        rejectRun(new Error(`${compiler} stopped on ${signal}.`))
        return
      }
      resolveRun({ status, stdout, stderr })
    })
  })
}

function describe(position: Diagnostic | Marker | MalformedMarker): string {
  return `${relative(root, position.file)}:${position.line}`
}
