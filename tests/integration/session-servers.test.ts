import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { join, sep } from 'node:path'
import { test } from 'node:test'
import { isPlainObject } from '../../src/protocol/schema.ts'
import { holderPlace, thisSystem } from '../../src/session/place.ts'
import { answersAt, freePort, isRunning, linkPackage, repositoryRoot, scratchFolder, sourceCommand, waitFor, writeFiles } from './cli-harness.ts'

// Finding 3 of the door's review (D130): a run never shares an app server with a session. On the lamp shop, whose
// config starts its own server: `retest session open` starts the shop's server as a run does, so the first try reaches
// the shop; a holder killed outright takes that server with it, so nothing answers on the port after; and a plain
// `retest run` of the project ends the holder that keeps a red test's screen and its server, starts the server itself,
// and the next call naming the kept screen says a run closed it.

type Command = { code: number | null; stdout: string; stderr: string }

type Shop = { folder: string; env: NodeJS.ProcessEnv; port: number; record: string }

const shopFolder = join(repositoryRoot, 'examples/door-sample')
const commandWithinMs = 180_000

async function shopProject(t: TestContext): Promise<Shop> {
  const folder = await scratchFolder(t, 'retest-servers-')
  const files: Record<string, string> = {}
  for (const path of readdirSync(shopFolder, { recursive: true, encoding: 'utf8' })) {
    const file = join(shopFolder, path)
    if (statSync(file).isFile()) files[path.split(sep).join('/')] = readFileSync(file, 'utf8')
  }
  await writeFiles(folder, files)
  await linkPackage(folder, '@rehearsal-labs/retest', repositoryRoot)
  const tmp = join(folder, 'tmp')
  await mkdir(tmp, { recursive: true })
  const port = await freePort()
  const env: NodeJS.ProcessEnv = { ...process.env, TMPDIR: tmp, ...(process.platform === 'win32' ? { TEMP: tmp, TMP: tmp } : {}), SHOP_PORT: String(port) }
  const place = holderPlace(realpathSync.native(folder), { ...thisSystem(), tmpdir: tmp })
  return { folder, env, port, record: place.record }
}

function retest(shop: Shop, args: readonly string[]): Promise<Command> {
  const [executable = process.execPath, ...leading] = sourceCommand
  return new Promise((resolve, reject) => {
    const child = spawn(executable, [...leading, ...args], { cwd: shop.folder, env: shop.env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (text: string) => (stdout += text))
    child.stderr.setEncoding('utf8').on('data', (text: string) => (stderr += text))
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`retest ${args.join(' ')} did not end within ${commandWithinMs} ms. stderr:\n${stderr}`))
    }, commandWithinMs)
    child.once('error', reject)
    child.once('close', (code) => {
      clearTimeout(timer)
      resolve({ code, stdout, stderr })
    })
  })
}

function holderPid(shop: Shop): number | undefined {
  if (!existsSync(shop.record)) return undefined
  const record: unknown = JSON.parse(readFileSync(shop.record, 'utf8'))
  return isPlainObject(record) && typeof record['pid'] === 'number' ? record['pid'] : undefined
}

function shown(t: TestContext, what: string, command: Command): void {
  t.diagnostic(`${what}, exit ${String(command.code)}:`)
  for (const line of `${command.stdout}${command.stderr}`.trimEnd().split('\n')) t.diagnostic(line)
}

test("an opened session starts the shop's server, a holder killed outright takes it along, and a plain run ends the holder and starts its own", { timeout: 900_000 }, async (t) => {
  const shop = await shopProject(t)
  const shopAddress = `http://127.0.0.1:${shop.port}/`
  t.after(() => {
    const pid = holderPid(shop)
    if (pid !== undefined && isRunning(pid)) process.kill(pid, 'SIGKILL')
  })
  assert.equal(await answersAt(shopAddress), false, 'nothing answers on the shop’s port before the session opens')

  const opened = await retest(shop, ['session', 'open'])
  shown(t, 'retest session open', opened)
  assert.equal(opened.code, 0, opened.stderr)
  const went = await retest(shop, ['session', 'try', "await page.goto('/')"])
  shown(t, 'retest session try goto', went)
  assert.equal(went.code, 0, 'the first try reaches the shop, whose server the holder started')
  assert.equal(await answersAt(shopAddress), true)

  const holder = holderPid(shop)
  assert.ok(holder !== undefined, 'a holder runs')
  process.kill(holder, 'SIGKILL')
  await waitFor('the killed holder to be gone', () => !isRunning(holder), 30_000)
  const ends = performance.now() + 30_000
  while ((await answersAt(shopAddress)) && performance.now() < ends) await new Promise((resolve) => setTimeout(resolve, 250)) // the watcher ends the server's group as the holder goes
  assert.equal(await answersAt(shopAddress), false, 'no server is left on the port for a later run to reuse')

  const kept = await retest(shop, ['run', 'tests/checkout.retest.ts:3', '--keep'])
  shown(t, 'retest run --keep', kept)
  assert.equal(kept.code, 1, kept.stderr)
  const session = /kept open as session (s\d+)/.exec(kept.stdout)?.[1]
  assert.ok(session !== undefined, kept.stdout)
  const output = join(shop.folder, 'plain-run')
  const plain = await retest(shop, ['run', 'tests/checkout.retest.ts:3', '--output', output])
  shown(t, 'retest run, plain', plain)
  assert.equal(plain.code, 1, `the shop's test is red on its own server too. stderr:\n${plain.stderr}`)
  const events = readFileSync(join(output, 'events.jsonl'), 'utf8').trim().split('\n').map((line): unknown => JSON.parse(line))
  const types = events.flatMap((event) => (isPlainObject(event) && typeof event['type'] === 'string' && event['type'].startsWith('app.') ? [event['type']] : []))
  assert.deepEqual(types, ['app.started'], 'the plain run started the server itself, and reused none')
  const look = await retest(shop, ['session', 'look', session])
  shown(t, `retest session look ${session}`, look)
  assert.equal(look.code, 2)
  assert.match(look.stderr, new RegExp(`Session ${session} has ended: a retest run of this project closed it, so that the run starts the app server itself`))
})
