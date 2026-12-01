import type { TestContext } from 'node:test'
import type { AgentHostOptions, AgentOpenRequest } from '../../src/agent/host.ts'
import type { AgentSession } from '../../src/agent/session.ts'
import type { AgentTarget } from '../../src/agent/targets.ts'
import type { AgentFakePage } from './agent-fakes.ts'
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { AgentHost, AgentHostError, hostOptionsProblem, openProblem, withStandInBrowsers } from '../../src/agent/host.ts'
import { isPlainObject } from '../../src/protocol/schema.ts'
import { SessionBudget } from '../../src/runner/sessions.ts'
import { agentFakeLauncher } from './agent-fakes.ts'

// The session library's extras that stay out of 0.6.0 (C-109, C-115, C-117, C-118, C-119): each is refused where an
// agent meets it, by name, in the words of the other left-out refusals, and a name that is nobody's still meets
// "unknown key" or "unknown option". Nothing refused reaches a browser.

const sandbox = 'it can turn off the sandbox or the popup blocker, or open a debugging port'
const targets: ReadonlyMap<string, AgentTarget> = new Map([['chrome', { engine: 'chromium', executablePath: '/fake/chrome' }]])

function hostOptions(): AgentHostOptions {
  return {
    targets: { chrome: { engine: 'chromium', executablePath: '/fake/chrome' } },
    budget: new SessionBudget({ perOwner: 4, host: 8 }),
    logFolder: '/tmp/retest-agent-unit-logs',
    timeouts: { setup: 2000, action: 1000, navigation: 1000, assertion: 300, cleanup: 300 },
  }
}

function request(overrides: Record<string, unknown> = {}): AgentOpenRequest & Record<string, unknown> {
  return { owner: 'agent-1', app: 'owner', purpose: 'discovery', target: 'chrome', engine: 'chromium', baseUrl: 'http://127.0.0.1:4173', ...overrides }
}

async function openSession(t: TestContext): Promise<{ session: AgentSession; page: AgentFakePage }> {
  const { launch, browsers } = agentFakeLauncher()
  const host = withStandInBrowsers(new AgentHost(hostOptions()), { chromium: launch })
  t.after(() => host.close())
  const opened = await host.open(request())
  assert.ok(opened.ok, opened.ok ? '' : opened.failure.message)
  const page = browsers.at(-1)?.pages.at(-1)
  assert.ok(page !== undefined)
  return { session: opened.session, page }
}

// Calls a member by name, as an agent's JavaScript would, and gives the failure it answered with.
async function answeredFailure(target: object, member: string, args: readonly unknown[]): Promise<Record<string, unknown>> {
  const value: unknown = Reflect.get(target, member)
  assert.equal(typeof value, 'function', member)
  const answer: unknown = typeof value === 'function' ? await Reflect.apply(value, target, args) : undefined
  assert.ok(isPlainObject(answer) && answer['ok'] === false, `${member} answered ${JSON.stringify(answer)}`)
  const failure = answer['failure']
  assert.ok(isPlainObject(failure))
  return failure
}

describe('the session extras that stay out of 0.6.0', () => {
  test("C-109: a session host's launch options are refused by name, on the host and on a target, and a target's own key is sent to the target", () => {
    const base = hostOptions()
    const asked = (extra: Record<string, unknown>): string | undefined => hostOptionsProblem({ ...base, ...extra })?.message
    assert.equal(asked({ slowMo: 50 }), 'The agent host: slowMo: slowMo is not in Retest.')
    assert.equal(asked({ channel: 'chrome' }), 'The agent host: channel: a target takes it, under targets.<name>.channel.')
    assert.equal(asked({ targets: { chrome: { engine: 'chromium', channel: 'chrome' } } }), undefined, 'a target may name a Chromium channel, as a run starts Chrome')
    assert.equal(asked({ targets: { chrome: { engine: 'chromium', channel: 'safari' } } }), `The agent host: targets.chrome.channel: expected one of chrome, chrome-beta, chrome-dev, chrome-canary, msedge, msedge-beta, msedge-dev, msedge-canary, received "safari".`)
    assert.equal(asked({ timeout: 5000 }), "The agent host: timeout: timeout is not in Retest. The host's timeouts.setup is how long a launch may take.")
    assert.equal(asked({ tracesDir: '/tmp/traces' }), "The agent host: tracesDir: tracesDir is not in Retest: Playwright's trace keeps what a session typed, a secret among it, in a file Retest does not redact (R1).")
    assert.equal(asked({ headless: false }), 'The agent host: headless: a target takes it, under targets.<name>.headless.')
    assert.equal(asked({ targets: { chrome: { engine: 'chromium', executablePath: '/fake/chrome', args: ['--no-sandbox'] } } }), `The agent host: targets.chrome.args: args is not in Retest: ${sandbox}.`)
    assert.equal(asked({ targets: { chrome: { engine: 'chromium', executablePath: '/fake/chrome', chromiumSandbox: false } } }), `The agent host: targets.chrome.chromiumSandbox: chromiumSandbox is not in Retest: ${sandbox}.`)
    // A name that is nobody's still meets the generic sentence.
    assert.equal(asked({ colour: 'blue' }), 'The agent host: colour: unknown key.')
    assert.equal(asked({ targets: { chrome: { engine: 'chromium', executablePath: '/fake/chrome', colour: 'blue' } } }), 'The agent host: targets.chrome.colour: unknown key.')
    const withDevtools = { ...base, devtools: true }
    assert.throws(
      () => new AgentHost(withDevtools),
      (error: unknown) => error instanceof AgentHostError && error.failure.class === 'usage' && error.message === 'The agent host: devtools: devtools is not in Retest.',
    )
  })

  test("C-115: a proxy or emulation on a session's open request is refused by name, and nothing is launched", async (t) => {
    const emulation = 'emulation for an agent session is not in Retest. A session opens on the viewport its request names'
    assert.equal(openProblem(request({ proxy: { server: 'http://proxy.test:3128' } }), targets)?.message, 'The open request: proxy: a proxy for an agent session is not in Retest.')
    for (const key of ['emulation', 'isMobile', 'hasTouch', 'deviceScaleFactor', 'userAgent', 'locale', 'timezoneId', 'colorScheme']) {
      assert.equal(openProblem(request({ [key]: true }), targets)?.message, `The open request: ${key}: ${emulation}.`, key)
    }
    assert.equal(openProblem(request({ colour: 'blue' }), targets)?.message, 'The open request: colour: unknown key.')
    const { launch, browsers } = agentFakeLauncher()
    const host = withStandInBrowsers(new AgentHost(hostOptions()), { chromium: launch })
    t.after(() => host.close())
    const opened = await host.open(request({ isMobile: true, proxy: { server: 'http://proxy.test:3128' } }))
    assert.ok(!opened.ok)
    assert.equal(opened.failure.class, 'usage')
    assert.equal(opened.failure.message, `The open request has 2 problems:\n  isMobile: ${emulation}\n  proxy: a proxy for an agent session is not in Retest`)
    assert.equal(browsers.length, 0)
  })

  test("C-117: frame()'s formats are refused by name and no frame is taken; a name that is nobody's is unknown", async (t) => {
    const { session, page } = await openSession(t)
    let shots = 0
    const shoot = page.screenshot.bind(page)
    page.screenshot = async () => {
      shots += 1
      return shoot()
    }
    const oneFrame = 'a frame is one PNG of the page as the driver encoded it'
    for (const option of ['format', 'quality', 'maxWidth', 'type', 'scale', 'fullPage', 'clip']) {
      const refused = await answeredFailure(session, 'frame', [{ [option]: 1 }])
      assert.deepEqual(refused, { class: 'unsupported', message: `session.frame({ ${option} }) is not in Retest: ${oneFrame}.`, details: { option } }, option)
    }
    assert.equal((await answeredFailure(session, 'frame', [{ timeout: 500 }]))['message'], 'session.frame({ timeout }) is not in Retest. Give its time as timeoutMs.')
    assert.deepEqual(await answeredFailure(session, 'frame', [{ colour: 'blue' }]), { class: 'usage', message: 'Unknown frame() option "colour". Its option is timeoutMs.', details: { option: 'colour' } })
    assert.equal(shots, 0)
    const framed = await session.frame({ timeoutMs: 500 })
    assert.ok(framed.ok)
    assert.equal(framed.frame.format, 'png')
    assert.equal(shots, 1)
  })

  test("C-118: downloads in a session are refused by name, at open and as a member, never a TypeError", async (t) => {
    const instead = 'A test catches a download with page.download().'
    for (const key of ['downloads', 'acceptDownloads']) {
      assert.equal(openProblem(request({ [key]: key === 'downloads' ? '/tmp/downloads' : true }), targets)?.message, `The open request: ${key}: a download folder for an agent session is not in Retest. ${instead}`, key)
    }
    const { session } = await openSession(t)
    assert.deepEqual(await answeredFailure(session, 'downloads', []), { class: 'unsupported', message: `session.downloads() is not in Retest. ${instead}`, details: { member: 'session.downloads' } })
    assert.ok(!Object.keys(session).includes('downloads'))
  })

  test('C-119: diagnostics() in a session is refused by name and points to the look, never a TypeError', async (t) => {
    const { session } = await openSession(t)
    assert.deepEqual(await answeredFailure(session, 'diagnostics', []), {
      class: 'unsupported',
      message: "session.diagnostics() is not in Retest. A look through retest session look or retest mcp shows the page's console errors and failed requests.",
      details: { member: 'session.diagnostics' },
    })
    assert.equal(session.state, 'open')
  })
})
