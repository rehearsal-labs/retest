import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { firstLine } from './record.ts'

// Runs `other-user/attempt.ts` as a second user of the machine, who owns nothing of the run. The workflow makes the
// user and copies node, the attempt and playwright-core into a folder that user can read (`other-user/prepare-*`).

export type OtherAnswer = { ran: boolean; answer?: Record<string, unknown>; error?: string }

export const otherUserReady = process.env.PROBE_OTHER_USER === '1'
const otherFolder = process.env.PROBE_OTHER_DIR ?? ''

function collect(command: string, args: readonly string[], timeoutMs: number): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd: otherFolder || undefined, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8') })
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8') })
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs)
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code, stdout, stderr })
    })
    child.on('error', (error) => {
      clearTimeout(timer)
      resolve({ code: null, stdout, stderr: `${stderr}${firstLine(error)}` })
    })
  })
}

function parseAnswer(stdout: string): Record<string, unknown> | undefined {
  const line = stdout.trim().split('\n').reverse().find((part) => part.startsWith('{'))
  if (line === undefined) return undefined
  try {
    return JSON.parse(line) as Record<string, unknown>
  } catch {
    return undefined
  }
}

export async function asOtherUser(payload: Record<string, unknown>, timeoutMs = 40_000): Promise<OtherAnswer> {
  if (!otherUserReady) return { ran: false, error: process.env.PROBE_OTHER_ERROR ?? 'no other user was prepared on this machine' }
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64')
  if (process.platform !== 'win32') {
    const result = await collect('sudo', ['-n', '-u', 'probeother', join(otherFolder, 'node'), join(otherFolder, 'attempt.ts'), encoded], timeoutMs)
    const answer = parseAnswer(result.stdout)
    if (answer === undefined) return { ran: false, error: `no answer (exit ${String(result.code)}): ${firstLine(result.stderr || result.stdout)}` }
    return { ran: true, answer }
  }
  const id = randomUUID()
  const out = join(otherFolder, `out-${id}.txt`)
  const err = join(otherFolder, `err-${id}.txt`)
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "$secret = ConvertTo-SecureString $env:PROBE_OTHER_PASSWORD -AsPlainText -Force",
    "$credential = New-Object System.Management.Automation.PSCredential('probeother', $secret)",
    `$process = Start-Process -FilePath '${join(otherFolder, 'node.exe')}' -ArgumentList '${join(otherFolder, 'attempt.ts')}','${encoded}' -Credential $credential -WorkingDirectory '${otherFolder}' -RedirectStandardOutput '${out}' -RedirectStandardError '${err}' -Wait -PassThru`,
    'exit $process.ExitCode',
  ].join('; ')
  const result = await collect('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], timeoutMs)
  let stdout = ''
  let stderr = ''
  try { stdout = readFileSync(out, 'utf8') } catch { stdout = '' }
  try { stderr = readFileSync(err, 'utf8') } catch { stderr = '' }
  // A file the other user's process still holds cannot be removed yet; it is left for the machine to discard.
  for (const file of [out, err]) {
    try { rmSync(file, { force: true }) } catch { /* still held */ }
  }
  const answer = parseAnswer(stdout)
  if (answer === undefined) return { ran: false, error: `no answer (exit ${String(result.code)}): ${firstLine(stderr || result.stderr || result.stdout)}` }
  return { ran: true, answer }
}

/** One line for a table cell: what the other user got. */
export function otherCell(answer: OtherAnswer): string {
  if (!answer.ran || answer.answer === undefined) return `not run: ${answer.error ?? 'unknown'}`
  const { user: _user, ...rest } = answer.answer
  return JSON.stringify(rest).slice(0, 300)
}
