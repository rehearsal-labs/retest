import type { AddressInfo } from 'node:net'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { chromium, defineConfig } from '../../src/index.ts'
import { defaultTimeouts, resolveSecrets, runFiles, validateConfig } from '../../src/runner/index.ts'

type Sample = { readonly file: string; readonly line: number; readonly playwright: boolean; readonly noStrict: boolean; readonly code: string }
const samplePassword = 'doc-sample-password'

const pages: Readonly<Record<string, string>> = {
  '/': `<!doctype html><title>Tasks</title><h1>Tasks</h1><label for="t">Title</label><input id="t" data-testid="task-title"><button data-testid="save-task" onclick="document.querySelector('[data-testid=saved-task]').textContent=document.querySelector('#t').value">Save</button><p data-testid="saved-task"></p>`,
  '/login': `<!doctype html><title>Login</title><label for="u">User name</label><input id="u"><label for="p">Password</label><input id="p" type="password"><button onclick="if(document.querySelector('#p').value==='${samplePassword}'){const u=document.querySelector('#u').value;localStorage.setItem('user',u);document.querySelector('[data-testid=account]').textContent='Signed in as '+u}">Sign in</button><p data-testid="account"></p>`,
  '/account': `<!doctype html><title>Account</title><p data-testid="account"></p><script>document.querySelector('[data-testid=account]').textContent='Signed in as '+(localStorage.getItem('user')||'')</script>`,
  '/items': `<!doctype html><title>Items</title><ul><li>Milk <button onclick="document.querySelector('[data-testid=status]').textContent='Removed Milk'">Remove</button></li><li>Bread <button>Remove</button></li></ul><p data-testid="status"></p>`,
  '/frame': `<!doctype html><title>Frame</title><iframe title="Inner panel" src="/frame-inner" style="width:300px;height:150px"></iframe>`,
  '/frame-inner': `<!doctype html><title>Inner</title><button onclick="document.querySelector('[data-testid=frame-status]').textContent='Confirmed'">Confirm</button><p data-testid="frame-status"></p>`,
  '/drag': `<!doctype html><title>Drag</title><div data-testid="card" draggable="true" style="width:80px;height:40px;background:#cde">Card</div><div data-testid="done-column" style="width:120px;height:80px;background:#eee">Done</div><p data-testid="drag-status"></p><script>const c=document.querySelector('[data-testid=card]'),d=document.querySelector('[data-testid=done-column]');c.addEventListener('dragstart',e=>e.dataTransfer.setData('text/plain','card'));d.addEventListener('dragover',e=>e.preventDefault());d.addEventListener('drop',e=>{e.preventDefault();document.querySelector('[data-testid=drag-status]').textContent='Dropped '+e.dataTransfer.getData('text/plain')})</script>`,
  '/files': `<!doctype html><title>Files</title><label>Attachment <input type="file" onchange="document.querySelector('[data-testid=upload-status]').textContent='Uploaded '+(this.files[0]?.name||'')"></label><p data-testid="upload-status"></p>`,
  '/dialogs': `<!doctype html><title>Dialogs</title><button onclick="if(confirm('Delete this item?'))document.querySelector('[data-testid=dialog-status]').textContent='Deleted'">Delete</button><p data-testid="dialog-status"></p>`,
  '/popup': `<!doctype html><title>Popup</title><a href="/help" target="_blank">Help</a>`,
  '/help': `<!doctype html><title>Help</title><h1>Help center</h1>`,
  '/layout': `<!doctype html><title>Layout</title><body style="margin:16px"><button data-testid="save-btn" style="margin-right:24px">Save</button><a data-testid="help-link" href="#help">Help</a><span data-testid="price" style="margin-left:24px">$10</span></body>`,
  '/api-view': `<!doctype html><title>API</title><p data-testid="api-result"></p><script>fetch('/api/tasks').then(r=>r.json()).then(d=>{document.querySelector('[data-testid=api-result]').textContent=d[0]?.title||''})</script>`,
}

function collectMarkdown(root: string): string[] {
  const files: string[] = existsSync(join(root, 'README.md')) ? ['README.md'] : []
  const walk = (directory: string): void => {
    if (!existsSync(directory)) return
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(directory, entry.name)
      if (entry.isDirectory() && entry.name !== 'node_modules' && !entry.name.startsWith('.')) walk(full)
      else if (entry.isFile() && entry.name.endsWith('.md')) files.push(relative(root, full).split('\\').join('/'))
    }
  }
  walk(join(root, 'docs'))
  return files
}

function extractSamples(root: string): Sample[] {
  const samples: Sample[] = []
  for (const file of collectMarkdown(root)) {
    const lines = readFileSync(join(root, file), 'utf8').split(/\r?\n/)
    for (let index = 0; index < lines.length; index++) {
      const open = /^```ts\s+runnable(?:\s+(playwright))?(?:\s+(no-strict))?\s*$/.exec(lines[index] ?? '')
      if (open === null) continue
      const start = index + 1
      const body: string[] = []
      while (++index < lines.length && !/^```\s*$/.test(lines[index] ?? '')) body.push(lines[index] ?? '')
      samples.push({ file, line: start, playwright: open[1] === 'playwright', noStrict: open[2] === 'no-strict', code: `${body.join('\n')}\n` })
    }
  }
  return samples
}

async function startFixture(): Promise<{ readonly url: string; close(): Promise<void> }> {
  const server = createServer((request, response) => {
    const pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname
    if (pathname === '/api/tasks') return void response.writeHead(200, { 'content-type': 'application/json' }).end('[]')
    const html = pages[pathname]
    response.writeHead(html === undefined ? 404 : 200, { 'content-type': 'text/html; charset=utf-8' }).end(html ?? 'Not found')
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const port = (server.address() as AddressInfo).port
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise<void>((done) => server.close(() => done())) }
}

export async function checkDocSamples(root: string = process.cwd()): Promise<{ readonly samples: number; readonly files: number }> {
  const samples = extractSamples(root)
  if (samples.length === 0) throw new Error('No runnable documentation samples were found.')
  const fixture = await startFixture()
  const work = mkdtempSync(join(tmpdir(), 'retest-doc-samples-'))
  try {
    const browser = process.env['RETEST_TEST_BROWSER']
    const loaded = validateConfig(
      defineConfig({
        apps: { web: chromium({ ...(browser ? { executablePath: browser } : {}), baseUrl: fixture.url }) },
        tags: ['smoke'],
        states: ['signed-in'],
        secrets: { password: () => samplePassword },
      }),
      join(work, 'retest.config.ts'),
    )
    if (!loaded.ok) throw new Error(loaded.failure.message)
    const secrets = resolveSecrets(loaded.config, {})
    if (!secrets.ok) throw new Error(secrets.failure.message)
    for (const [playwright, noStrict] of [[false, false], [false, true], [true, false], [true, true]] as const) {
      const group = samples.filter((sample) => sample.playwright === playwright && sample.noStrict === noStrict)
      if (group.length === 0) continue
      const tag = `${playwright ? 'pw' : 'retest'}${noStrict ? '-no-strict' : ''}`
      const dir = join(work, tag)
      mkdirSync(dir, { recursive: true })
      const origin = new Map<string, Sample>()
      const files = group.map((sample, index) => {
        const name = `sample-${String(index + 1).padStart(2, '0')}.${playwright ? 'spec' : 'retest'}.ts`
        writeFileSync(join(dir, name), sample.code)
        origin.set(name, sample)
        return join(dir, name)
      })
      const result = await runFiles(
        {
          files,
          rootDir: dir,
          apps: { kind: 'config', config: loaded.config, secrets: secrets.secrets },
          timeouts: defaultTimeouts,
          outputDir: join(work, `run-${tag}`),
          headless: true,
          workers: 1,
          ...(playwright ? { playwright: true as const } : {}), ...(noStrict ? { strict: false } : {}),
          signal: new AbortController().signal,
          lastRunFile: false,
        },
        [],
      )
      const tests = result.files.flatMap((entry) => entry.tests)
      const fileFailures = result.files.filter((entry) => entry.failure !== undefined).map((entry) => {
        const source = origin.get(entry.file)
        return `${source === undefined ? entry.file : `${source.file}:${source.line}`}: ${entry.failure?.message}`
      })
      const problems = tests.filter((item) => item.status !== 'passed' || item.warning !== undefined)
      if (result.status !== 'passed' || fileFailures.length > 0 || problems.length > 0) {
        const detail = [
          ...fileFailures,
          ...problems.map((item) => {
            const source = origin.get(item.file)
            const where = source === undefined ? item.file : `${source.file}:${source.line}`
            return `${where} (${item.name}): ${item.failure?.message ?? item.warning?.message ?? item.status}`
          }),
        ]
        throw new Error(`Doc samples failed:\n${detail.join('\n') || result.failure?.message || result.status}`)
      }
    }
    return { samples: samples.length, files: new Set(samples.map((sample) => sample.file)).size }
  } finally {
    await fixture.close()
    rmSync(work, { recursive: true, force: true })
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { samples, files } = await checkDocSamples()
  process.stdout.write(`Doc samples passed (${samples} samples across ${files} files).\n`)
}
