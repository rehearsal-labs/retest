import type { EventBody, RetestEvent, RunStatus, TestStatus } from '../../src/protocol/events.ts'
import type { RunResult } from '../../src/protocol/result.ts'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { linkSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, test } from 'node:test'
import { eventsFile } from '../../src/protocol/run-folder.ts'
import { titleWithin } from '../../src/reporters/format.ts'
import { buildReport } from '../../src/reporters/html/build-report.ts'
import { artifactHref, escapeHtml, pageHref, scriptJson } from '../../src/reporters/html/escape.ts'
import { jumpScript, jumpScriptHash } from '../../src/reporters/html/jump-script.ts'
import { styleSheet } from '../../src/reporters/html/style.ts'
import { Redactor } from '../../src/runner/redactor.ts'
import { readEvents, readRunFolder } from '../../src/store/read-run-folder.ts'
import { fakeCli } from './cli-fixtures.ts'
import {
  actionFailureRun,
  cleanupFailureRun,
  collectionFailureRun,
  failingRun,
  file,
  lateErrorRun,
  launchFailureRun,
  lostBrowserRun,
  passingRun,
  plain,
  projectFolder,
  resultOf,
  savesTask,
  showsCount,
  stamp,
  temporaryFolder,
  timedOutRun,
} from './reporters-fixtures.ts'
import {
  configFiles,
  configFolder,
  configRun,
  configScreenshot,
  configTest,
  diagnosticsArtifact,
  evaluationDiagnosticsPath,
  evaluationFramePath,
  extendedEvidenceRun,
  missingEvaluationFramePath,
  mp4,
  png,
  recordedRun,
  recordingPath,
  recordingRecord,
  reportOf,
  writeFolder,
} from './reporters-html-fixtures.ts'

const dataBlockPattern = /<script type="application\/json" id="retest-outcome">([^<]*)<\/script>/g
const clocksBlockPattern = /<script type="application\/json" id="retest-recording-clocks">([^<]*)<\/script>/g

// Hostile text as an app, a test or a judge could hand the report: markup, attribute breakouts, entities, comments,
// script ends, scheme tricks, control characters and broken UTF-16.
const hostileStrings = [
  '<script>alert(1)</script>',
  '<img src=x onerror=alert(1)>',
  '" onmouseover="alert(1)',
  "' onfocus='alert(1)' autofocus='",
  '`onclick=alert(1)`',
  '</textarea><svg onload=alert(1)>',
  '<!-- comment --> <![CDATA[ x ]]>',
  '&lt;script&gt; &amp; &#60; &#x3c;',
  '</title></head><body onload=alert(1)>',
  'a\u0000b',
  'lone \uD800 high and lone \uDC00 low',
  'pair \uD83D\uDE00 kept',
  '\u202Eevil\u202C right-to-left',
  'line\nbreak\r\ttab',
  '</script><script>alert(1)</script>',
  '\u2028\u2029',
]

const decodes: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&#96;': '`' }

function decodeEntities(text: string): string {
  return text.replace(/&(?:amp|lt|gt|quot|#39|#96);/g, (entity) => decodes[entity] ?? entity)
}

describe('escapeHtml', () => {
  test('no hostile string keeps a character that can end a text, a quoted attribute or start a tag', () => {
    for (const text of hostileStrings) {
      const escaped = escapeHtml(text)
      assert.doesNotMatch(escaped, /[<>"'`\u0000]/, JSON.stringify(text))
      for (const ampersand of escaped.matchAll(/&/g)) {
        assert.match(escaped.slice(ampersand.index), /^&(?:amp|lt|gt|quot|#39|#96);/, `every & begins an entity it wrote: ${JSON.stringify(text)}`)
      }
    }
  })

  test('decoding what it wrote gives the text back, with NUL and lone surrogates as U+FFFD and nothing else changed', () => {
    for (const text of hostileStrings) {
      const expected = text.replace(/\u0000|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD')
      assert.equal(decodeEntities(escapeHtml(text)), expected, JSON.stringify(text))
    }
    assert.equal(escapeHtml('pair \uD83D\uDE00 kept'), 'pair \uD83D\uDE00 kept')
    assert.equal(escapeHtml('a\u0000b'), 'a\uFFFDb')
    assert.equal(escapeHtml('&lt;'), '&amp;lt;', 'an entity in app text is shown as typed, never read')
  })

  test('the output is well-formed UTF-16', () => {
    for (const text of hostileStrings) assert.equal(escapeHtml(text).isWellFormed(), true, JSON.stringify(text))
  })

  test('every one of 5000 random strings over the dangerous characters comes out with none of them raw', () => {
    const alphabet = ['<', '>', '"', "'", '`', '&', '\u0000', '\uD800', '\uDC00', 'a', ' ', '=', '/', ';', '#', 'x', '\n']
    let seed = 7
    const next = (): number => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648
      return seed
    }
    for (let round = 0; round < 5000; round++) {
      const text = Array.from({ length: next() % 24 }, () => alphabet[next() % alphabet.length] ?? '').join('')
      const escaped = escapeHtml(text)
      assert.doesNotMatch(escaped, /[<>"'`\u0000]/)
      assert.equal(escaped.isWellFormed(), true)
    }
  })
})

describe('pageHref', () => {
  test('an http or https address becomes a link, without its user name or password', () => {
    assert.equal(pageHref('https://app.example/tasks'), 'https://app.example/tasks')
    assert.equal(pageHref('http://127.0.0.1:4173/'), 'http://127.0.0.1:4173/')
    assert.equal(pageHref('https://user:hunter2@app.example/a'), 'https://app.example/a')
    assert.equal(pageHref('  https://app.example/padded  '), 'https://app.example/padded')
  })

  test('any other scheme, a scheme in disguise, or text that is not an absolute address never becomes a link', () => {
    for (const address of [
      'javascript:alert(1)',
      'JavaScript:alert(1)',
      ' javascript:alert(1)',
      'java\tscript:alert(1)',
      'java\nscript:alert(1)',
      'jav&#x61;script:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)',
      'file:///etc/passwd',
      'blob:https://app.example/1',
      'mailto:a@example.com',
      '//evil.example/x',
      '/tasks',
      'tasks/1',
      '',
      'https//missing-colon',
    ]) {
      assert.equal(pageHref(address), undefined, JSON.stringify(address))
    }
  })

  test('quotes and angle brackets in an address cannot leave the attribute', () => {
    for (const address of ['https://app.example/"onmouseover="alert(1)', "https://app.example/?q='><script>alert(1)</script>", 'https://app.example/#"><img src=x onerror=alert(1)>', 'https://app.example/`x`']) {
      const href = pageHref(address)
      assert.ok(href !== undefined, address)
      assert.doesNotMatch(href, /[<>"'`]/, address)
    }
  })
})

describe('artifactHref', () => {
  test('a portable reference becomes a relative link to the file in the run folder', () => {
    assert.equal(artifactHref('artifacts/k3v9q0x2mb/web-0123456789abc/screenshot-failure-1.png'), 'artifacts/k3v9q0x2mb/web-0123456789abc/screenshot-failure-1.png')
    assert.equal(artifactHref('diagnostics/k3v9q0x2mb.web-0123456789abc.jsonl'), 'diagnostics/k3v9q0x2mb.web-0123456789abc.jsonl')
  })

  test('a reference that could leave the run folder or carry a scheme never becomes a link', () => {
    for (const reference of ['../secret.png', 'artifacts/../../secret.png', '/etc/passwd', '//evil.example/x.png', 'javascript:alert(1)', 'artifacts\\..\\x.png', 'artifacts/%2e%2e/x.png', 'artifacts/"onerror="alert(1).png', 'artifacts/<x>.png', 'artifacts/./x.png', '', 'https://evil.example/x.png']) {
      assert.equal(artifactHref(reference), undefined, JSON.stringify(reference))
    }
  })
})

describe('scriptJson', () => {
  test('no app text can end the script element or open a comment, and the value reads back the same', () => {
    const value = { title: '</script><script>alert(1)</script>', comment: '<!-- x -->', amp: 'a&b', lines: '\u2028\u2029', nested: ['</SCRIPT>', { deep: '</script >' }], number: 1.5, empty: null, flag: true }
    const text = scriptJson(value)
    assert.doesNotMatch(text, /[<>&\u2028\u2029]/)
    assert.deepEqual(JSON.parse(text), value)
    for (const sample of hostileStrings) {
      const written = scriptJson(sample)
      assert.doesNotMatch(written, /[<>&\u2028\u2029]/, JSON.stringify(sample))
      assert.equal(JSON.parse(written), sample)
    }
  })
})

// Everything a run records came from a test, a page, a browser or a model, so the report must show all of it as text.
// These runs carry markup, attribute breakouts, script and `javascript:` addresses in every place a run records text,
// and check that the page holds no element, attribute or link the report did not write itself.
describe('HTML report safety and CSP', () => {
  const safetyRoot = projectFolder()

  const hostileFields = {
    title: '<script>alert("title")</script>" onmouseover="alert(1)',
    pageTitle: '</title><img src=x onerror=alert(3)>',
    pageUrl: 'javascript:alert(4)',
    actual: '"><svg onload=alert(5)>\u202egnp.exe',
    justification: '<a href="javascript:alert(8)">click</a> [here](javascript:alert(9)) </pre><script>alert(10)</script>',
    console: '</script><script>alert(6)</script><style>body{display:none}</style>',
    url: 'javascript:alert(7)//<b>',
    failure: '<b onclick="alert(11)">refused</b>',
  }

  const allowedTags = new Set([
    'html', 'head', 'meta', 'title', 'style', 'body', 'main', 'header', 'section', 'article', 'details', 'summary', 'div', 'p', 'span',
    'h1', 'h2', 'h3', 'h4', 'ul', 'li', 'dl', 'dt', 'dd', 'pre', 'code', 'strong', 'table', 'caption', 'thead', 'tbody', 'tr', 'th',
    'td', 'figure', 'figcaption', 'a', 'img', 'script', 'video', 'button',
  ])
  const allowedAttributes = new Set(['lang', 'charset', 'http-equiv', 'content', 'name', 'class', 'id', 'href', 'src', 'alt', 'width', 'height', 'loading', 'decoding', 'aria-labelledby', 'aria-label', 'aria-live', 'role', 'scope', 'open', 'type', 'controls', 'preload'])
  const fixedScriptHash = 'sha256-U7D3WVo/N0aKSN74mGWTy2vKCdyC74A8klat6F+HW+o='
  const tagPattern = /<(!doctype html|\/?[a-z][a-z0-9]*)((?:\s+[a-z][a-z0-9-]*(?:="[^"<>]*")?)*)\s*>/g
  const attributePattern = /\s+([a-z][a-z0-9-]*)(?:="([^"]*)")?/g

  type Tag = { name: string; attributes: [string, string][] }

  /** Every tag in a report, after checking that each `<` in it begins one, so nothing else can be markup. */
  function tagsOf(html: string): Tag[] {
    const tags: Tag[] = []
    let covered = 0
    for (const match of html.matchAll(tagPattern)) {
      const [whole, name = '', attributes = ''] = match
      covered += 1
      const parsed = [...attributes.matchAll(attributePattern)].map(([, attribute = '', value = '']): [string, string] => [attribute, value])
      assert.equal(attributes.replace(attributePattern, '').trim(), '', `every part of ${whole} is an attribute`)
      tags.push({ name: name.toLowerCase(), attributes: parsed })
    }
    assert.equal(covered, html.split('<').length - 1, 'every "<" in the report begins a tag the report wrote')
    return tags
  }

  function assertOnlyOwnMarkup(html: string): void {
    const scriptsInFile = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)]
    assert.deepEqual(scriptsInFile.map(([whole]) => whole.slice(0, whole.indexOf('>') + 1)), [
      '<script type="application/json" id="retest-outcome">',
      '<script type="application/json" id="retest-recording-clocks">',
      '<script>',
    ], 'exactly two passive blocks and one attribute-free fixed script')
    const executable = scriptsInFile[2]?.[1] ?? ''
    assert.equal(`sha256-${createHash('sha256').update(executable).digest('base64')}`, fixedScriptHash, 'executable bytes are pinned independently of the implementation')
    assert.equal(jumpScriptHash, fixedScriptHash)
    assert.equal(executable, jumpScript)
    const policy = `default-src 'none'; img-src 'self' file:; media-src 'self' file:; style-src 'sha256-${createHash('sha256').update(styleSheet).digest('base64')}'; script-src '${fixedScriptHash}'; script-src-attr 'none'; object-src 'none'; base-uri 'none'; form-action 'none'`
    assert.deepEqual([...html.matchAll(/<meta http-equiv="Content-Security-Policy" content="([^"]*)">/g)].map((match) => match[1]), [policy.replaceAll("'", '&#39;')], 'one exact CSP, no extra executable sources')
    assert.ok(html.indexOf('Content-Security-Policy') < html.indexOf('<style>'))
    // Check every markup character outside the constant executable bytes.
    const tags = tagsOf(html.replace(`<script>${executable}</script>`, '<script></script>'))
    for (const { name, attributes } of tags) {
      if (name === '!doctype html') continue
      assert.ok(allowedTags.has(name.replace(/^\//, '')), `an element the report never writes: <${name}>`)
      for (const [attribute, value] of attributes) {
        assert.ok(allowedAttributes.has(attribute) || attribute.startsWith('data-'), `an attribute the report never writes: ${attribute} on <${name}>`)
        // The fixed script reads step times and recording identities from specific data attributes, never as addresses or code.
        if (!attribute.startsWith('data-')) assert.doesNotMatch(value, /javascript:/i, `a script address in ${attribute}`)
        if (attribute === 'href' || attribute === 'src') assert.match(value, /^(#[a-z0-9-]+|[A-Za-z0-9_-][A-Za-z0-9._-]*(\/[A-Za-z0-9_-][A-Za-z0-9._-]*)*)$/, `a link outside the run folder: ${value}`)
      }
    }
    // The only executable element is the fixed script. Both data blocks have exactly their JSON type and id.
    const scripts = tags.filter((tag) => tag.name === 'script')
    assert.deepEqual(scripts, [
      { name: 'script', attributes: [['type', 'application/json'], ['id', 'retest-outcome']] },
      { name: 'script', attributes: [['type', 'application/json'], ['id', 'retest-recording-clocks']] },
      { name: 'script', attributes: [] },
    ])
    for (const pattern of [dataBlockPattern, clocksBlockPattern]) {
      const blocks = [...html.matchAll(pattern)]
      assert.equal(blocks.length, 1, 'each data block holds no "<", so nothing in it can end it')
      assert.doesNotMatch(blocks[0]?.[1] ?? '', /[<>&\u2028\u2029]/)
      JSON.parse(blocks[0]?.[1] ?? '')
    }
    assert.equal(tags.filter((tag) => tag.name === 'style').length, 1, 'one style element, the report’s own')
  }

  /** The outcome data block, read back as `JSON.parse` reads it. */
  function outcomeBlock(html: string): unknown {
    const [match] = [...html.matchAll(dataBlockPattern)]
    assert.ok(match?.[1] !== undefined, 'the report carries its outcome data block')
    return JSON.parse(match[1])
  }

  /** The report's text as a reader sees it, entities read back. */
  function visibleRaw(html: string): string {
    return html
      .replace(/<style>[\s\S]*?<\/style>/, '')
      .replace(dataBlockPattern, '')
      .replace(clocksBlockPattern, '')
      .replace(`<script>${jumpScript}</script>`, '')
      .replace(/<[^>]+>/g, ' ')
      .replaceAll('&lt;', '<')
      .replaceAll('&gt;', '>')
      .replaceAll('&quot;', '"')
      .replaceAll('&#39;', "'")
      .replaceAll('&#96;', '`')
      .replaceAll('&amp;', '&')
  }

  describe('a report of hostile text', async () => {
    const html = await reportOf(configFolder(safetyRoot, 'hostile', hostileFields))
    const text = visibleRaw(html)

    test('holds no element, attribute or link the report did not write', async () => {
      assertOnlyOwnMarkup(html)
    })

    test('shows the test title, the page title and its address as text', async () => {
      assert.ok(text.includes(hostileFields.title), 'the title is shown whole')
      assert.ok(html.includes('&lt;script&gt;alert(&quot;title&quot;)&lt;/script&gt;&quot; onmouseover=&quot;alert(1)'))
      assert.ok(text.includes('</title><img src=x onerror=alert(3)>'), 'the page title is shown whole')
      assert.ok(text.includes('javascript:alert(4)'), 'the page address is shown as text')
      assert.doesNotMatch(html, /<a [^>]*href="javascript/i)
    })

    test('shows a received value that tries to break out, and writes the direction override as its escape', async () => {
      assert.ok(text.includes('"\\"><svg onload=alert(5)>\\u202egnp.exe"'), text.slice(text.indexOf('Received'), text.indexOf('Received') + 120))
      assert.ok(!html.includes('\u202e'), 'no direction override reaches the page')
    })

    test('shows console text, network addresses and failure reasons as text', async () => {
      assert.ok(text.includes(hostileFields.console))
      assert.ok(text.includes(hostileFields.url))
      assert.ok(text.includes(hostileFields.failure))
    })

    test('shows the judge’s words as quoted text, never as a link or markup', async () => {
      assert.ok(text.includes(JSON.stringify(hostileFields.justification)))
      assert.doesNotMatch(html, /<a href="javascript/i)
    })

    test('puts no title text into the page’s own title element unescaped', async () => {
      const title = /<title>([\s\S]*?)<\/title>/.exec(html)?.[1] ?? ''
      assert.doesNotMatch(title, /</)
    })

    test('carries a title holding </script> in its data block, which it cannot end, and reads it back whole', async () => {
      assert.ok(hostileFields.title.includes('</script>'))
      const block = [...html.matchAll(dataBlockPattern)][0]?.[1] ?? ''
      assert.ok(block.includes('\\u003c/script\\u003e'), 'the end tag is written as JSON escapes')
      assert.doesNotMatch(block, /[<>&]/)
      assert.deepEqual(outcomeBlock(html), {
        version: 1,
        runId: 'run-1',
        status: 'failed',
        exitCode: 1,
        complete: true,
        source: 'result.json',
        counts: { passed: 0, failed: 1, error: 0, notRun: 0, inconclusive: 0 },
        tests: [{ testId: configTest, name: hostileFields.title, variantKey: 'web=chrome', status: 'failed', failureClass: 'check_failed', evidence: 'partial' }],
      })
    })
  })

  describe('recordings', async () => {
    test('hostile titles, paths and recording ids stay inert in both JSON blocks and never enter the fixed script', async () => {
      const recordingId = '</script><script>alert("recording")</script>" ] #test-1'
      const path = 'artifacts/</script><img src=x onerror=alert(2)>.mp4'
      const events = recordedRun(safetyRoot, recordingRecord({ recordingId, path })).map((event): RetestEvent => (event.type === 'test.started' ? { ...event, name: hostileFields.title } : event))
      const result = resultOf(events)
      for (const entry of result.files) for (const item of entry.tests) item.name = hostileFields.title
      const html = await reportOf(writeFolder(safetyRoot, 'recording-hostile-blocks', { events, result, files: configFiles() }))
      assertOnlyOwnMarkup(html)
      const outcome = JSON.parse([...html.matchAll(dataBlockPattern)][0]?.[1] ?? '') as { tests: { name: string }[] }
      const clocks = JSON.parse([...html.matchAll(clocksBlockPattern)][0]?.[1] ?? '') as { tests: { name: string; recordings: { recordingId: string; path: string }[] }[] }
      assert.equal(outcome.tests[0]?.name, hostileFields.title)
      assert.equal(clocks.tests[0]?.name, hostileFields.title)
      assert.equal(clocks.tests[0]?.recordings[0]?.recordingId, recordingId)
      assert.equal(clocks.tests[0]?.recordings[0]?.path, path)
    })

    test('the safety contract rejects an added script, changed executable bytes, handler, data block or CSP', async () => {
      const events = recordedRun(safetyRoot)
      const html = await reportOf(writeFolder(safetyRoot, 'safety-mutants', { events, result: resultOf(events), files: { ...configFiles(), [recordingPath]: mp4() } }))
      assertOnlyOwnMarkup(html)
      for (const mutant of [
        html.replace('</body>', '<script>alert(1)</script></body>'),
        html.replace('<script>', '<script>/* changed */'),
        html.replace('<script>', '<script src="evil.js">'),
        html.replace('<video ', '<video onplay="alert(1)" '),
        html.replace('id="retest-recording-clocks"', 'id="another-block"'),
        html.replace(`script-src &#39;${fixedScriptHash}&#39;`, "script-src &#39;unsafe-inline&#39;"),
      ]) assert.throws(() => assertOnlyOwnMarkup(mutant))
    })

    test('a video is shown only by its portable path, and a recording whose path or gaps carry markup shows them as text', async () => {
      const shown = recordedRun(safetyRoot)
      const fine = await reportOf(writeFolder(safetyRoot, 'recording-fine', { events: shown, result: resultOf(shown), files: { ...configFiles(), [recordingPath]: mp4() } }))
      assertOnlyOwnMarkup(fine)
      assert.equal([...fine.matchAll(/<video\b/g)].length, 1)

      const path = 'artifacts/"><script>alert(1)</script>.mp4'
      const partialPath = '../../outside/<b onclick="alert(2)">.partial'
      const gap = { code: 'capture_unavailable' as const, message: '<img src=x onerror=alert(3)> javascript:alert(4)' }
      const hostileEvents = recordedRun(safetyRoot, recordingRecord({ status: 'partial', path, partialPath, gaps: [gap] }))
      const html = await reportOf(writeFolder(safetyRoot, 'recording-hostile', { events: hostileEvents, result: resultOf(hostileEvents), files: configFiles() }))
      assertOnlyOwnMarkup(html)
      assert.doesNotMatch(html, /<video/, 'no video from a path that is not a portable reference')
      assert.ok(html.includes('data-refusal="invalid_reference"><strong>Recording 1 of web cannot be shown</strong>'))
      const text = visibleRaw(html)
      assert.ok(text.includes(path) && text.includes(gap.message), 'the path and the gap are shown as text')
    })
  })

  describe('secrets', async () => {
    // The run writes `{{name}}` for a secret in every text it records, so the report shows the placeholder. The value can
    // still sit in files the report must never read: logs, saved sign-in state, a file no record names, and a file outside
    // the folder that a link inside it points at.
    const value = 'orchid-harbor-7731'

    test('a secret the events hold as its placeholder stays the placeholder, and no file that holds the value is read', async () => {
      const events = configRun(safetyRoot, { actual: '{{password}}', pageTitle: 'Signed in as {{password}}' }).map((event): RetestEvent => {
        if (event.type !== 'action.completed' || event.command !== 'fill') return event
        const { valueLength: _length, ...typed } = event
        return { ...typed, secret: 'password' }
      })
      const folder = writeFolder(safetyRoot, 'secrets', {
        events,
        result: resultOf(events),
        files: {
          [configScreenshot]: png(8, 8),
          'logs/web.log': `typed ${value}\n`,
          'states/signed-in.json': JSON.stringify({ cookies: [{ name: 'session', value }] }),
          'artifacts/notes.txt': value,
        },
      })
      writeFileSync(join(safetyRoot, 'secret-value-outside.txt'), value)
      symlinkSync(join(safetyRoot, 'secret-value-outside.txt'), join(folder, 'artifacts', 'linked.png'))
      const html = await reportOf(folder)
      assert.ok(!html.includes(value), 'the value appears nowhere in the report')
      const text = visibleRaw(html)
      assert.match(text, /fill getByTestId\('task-title'\), \{\{password\}\}/)
      assert.match(text, /\+ Received\s+"\{\{password\}\}"/, 'the received value is the placeholder')
      assert.match(text, /"Signed in as \{\{password\}\}" at http:\/\/127\.0\.0\.1:4173\//, 'the page title is the placeholder')
    })
  })

  describe('artifact paths a record should never hold', async () => {
    // A record's path is a portable reference inside the run folder; one that climbs out or carries a scheme is never
    // linked or read, and the report says why where the picture would have been.
    function withPaths(events: readonly RetestEvent[], paths: { screenshot: string; judged: string }): RetestEvent[] {
      return events.map((event) => {
        if (event.type === 'evidence.captured') return { ...event, path: paths.screenshot }
        if (event.type !== 'evaluation.finished' || event.evaluation.checkId !== 'task-saved') return event
        return { ...event, evaluation: { ...event.evaluation, evidence: event.evaluation.evidence.map((evidence) => ({ ...evidence, path: paths.judged })) } }
      })
    }

    for (const [label, paths] of [
      ['a path that climbs out of the folder', { screenshot: '../../../etc/passwd', judged: '../outside.png' }],
      ['an absolute path', { screenshot: '/etc/passwd', judged: '/tmp/outside.png' }],
      ['a script address', { screenshot: 'javascript:alert(1)', judged: 'data:image/png;base64,AAAA' }],
      ['a path with markup in it', { screenshot: 'artifacts/"><img src=x onerror=alert(1)>.png', judged: 'artifacts/a b.png' }],
    ] as const) {
      test(label, async () => {
        const events = withPaths(configRun(safetyRoot), paths)
        const html = await reportOf(writeFolder(safetyRoot, `paths-${label.replaceAll(' ', '-')}`, { events, result: resultOf(events), files: { [configScreenshot]: png(8, 8) } }))
        assertOnlyOwnMarkup(html)
        assert.doesNotMatch(html, /<img/, 'no picture is shown from a path outside the folder')
        const escaped = (reference: string): string => reference.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
        assert.ok(html.includes(`<div class="gap" data-reference="${escaped(paths.screenshot)}" data-refusal="invalid_reference"><strong>Failure screenshot of web cannot be shown</strong>`), 'the failure screenshot is named by its reference, refused')
        assert.ok(html.includes(`<div class="gap" data-reference="${escaped(paths.judged)}" data-refusal="invalid_reference"><strong>Screenshot e1 of web for AI check task-saved cannot be shown</strong>`), 'the judged screenshot is named by its reference, refused')
        assert.ok(visibleRaw(html).includes(paths.screenshot), 'the reference is shown as text')
      })
    }

    test('a link in the folder that leads out of it is refused, not followed', async () => {
      const events = configRun(safetyRoot)
      const folder = writeFolder(safetyRoot, 'linked', { events, result: resultOf(events) })
      writeFileSync(join(safetyRoot, 'secret-outside.png'), png(4, 4))
      mkdirSync(join(folder, 'artifacts'), { recursive: true })
      symlinkSync(join(safetyRoot, 'secret-outside.png'), join(folder, configScreenshot))
      const html = await reportOf(folder)
      assert.doesNotMatch(html, new RegExp(`<img src="${configScreenshot}"`))
      assert.ok(html.includes(`<div class="gap" data-reference="${configScreenshot}" data-refusal="outside_run_folder">`))
    })

    test('a file in the folder with a second name outside it is refused, not shown', async () => {
      const events = configRun(safetyRoot)
      const folder = writeFolder(safetyRoot, 'hard-linked', { events, result: resultOf(events) })
      writeFileSync(join(safetyRoot, 'hard-outside.png'), png(4, 4))
      mkdirSync(join(folder, 'artifacts'), { recursive: true })
      linkSync(join(safetyRoot, 'hard-outside.png'), join(folder, configScreenshot))
      const html = await reportOf(folder)
      assert.doesNotMatch(html, new RegExp(`<img src="${configScreenshot}"`))
      assert.ok(html.includes(`<div class="gap" data-reference="${configScreenshot}" data-refusal="hard_link">`))
    })
  })

  for (const kind of ['symlink', 'hard-link'] as const) {
    test(`refused diagnostics ${kind} has its name and refusal, with no clickable link`, async () => {
      const events = configRun(safetyRoot)
      const folder = writeFolder(safetyRoot, `diagnostics-${kind}`, { events, result: resultOf(events), files: { [configScreenshot]: png(8, 8) } })
      const outside = join(safetyRoot, `outside-diagnostics-${kind}.jsonl`)
      writeFileSync(outside, 'synthetic private diagnostics')
      mkdirSync(join(folder, 'diagnostics'), { recursive: true })
      if (kind === 'symlink') symlinkSync(outside, join(folder, diagnosticsArtifact))
      else linkSync(outside, join(folder, diagnosticsArtifact))
      const html = await reportOf(folder)
      assertOnlyOwnMarkup(html)
      assert.ok(html.includes(diagnosticsArtifact), 'keep the refused artifact name')
      assert.ok(html.includes('data-refusal='), 'keep the safe-reader refusal')
      assert.ok(!html.includes(`href="${diagnosticsArtifact}"`), 'a refused file has no link')
      assert.ok(!html.includes('synthetic private diagnostics'), 'do not read the outside content')
    })
  }

  for (const kind of ['frames', 'diagnostics'] as const) {
    test(`hostile ${kind} evidence keeps the exact fixed script, CSP and two passive JSON blocks`, async () => {
      const events = extendedEvidenceRun(safetyRoot, kind)
      const files = { ...configFiles(), [evaluationFramePath]: png(8, 8), [evaluationDiagnosticsPath]: JSON.stringify({ console: { records: [{ text: hostileFields.console }] } }) }
      const html = await reportOf(writeFolder(safetyRoot, `hostile-evaluation-${kind}`, { events, result: resultOf(events), files }))
      assertOnlyOwnMarkup(html)
      assert.ok(visibleRaw(html).includes(kind === 'diagnostics' ? hostileFields.console : 'Frames frames-e1'))
    })
  }
})

describe('report source security', () => {
  function relocated(events: RetestEvent[], path: string): RetestEvent[] {
    return events.map((event): RetestEvent => {
      if (event.type === 'assertion.failed') return { ...event, location: { file: path, line: 1, column: 1 } }
      if (event.type === 'test.finished' && event.failure !== undefined) return { ...event, failure: { ...event.failure, location: { file: path, line: 1, column: 1 } } }
      return event
    })
  }

  for (const kind of ['symlink', 'env'] as const) {
    test(`report source refuses the reviewer's ${kind} secret location`, async () => {
      const root = projectFolder()
      const outside = temporaryFolder()
      const secret = 'synthetic-source-private-value'
      const path = kind === 'symlink' ? 'linked.ts' : '.env'
      writeFileSync(join(outside, 'private.ts'), secret)
      if (kind === 'symlink') symlinkSync(join(outside, 'private.ts'), join(root, path))
      else writeFileSync(join(root, path), secret)
      const events = relocated(configRun(root), path)
      const result = resultOf(events)
      const directory = writeFolder(root, kind, { events, result, files: configFiles() })
      const input = { directory, shown: kind, source: 'run' as const, result, events, warnings: [], redactText: (text: string): string => text }
      const html = await buildReport(input)
      assert.ok(!html.includes(secret), 'source outside the loaded test bundle must never enter the report')
      assert.ok(html.includes(`${path}:1:1`), 'keep the recorded location')
    })
  }

  test('report source uses the run redactor on an approved loaded test file', async () => {
    const root = projectFolder()
    const secret = 'synthetic-loaded-source-value'
    writeFileSync(join(root, file), `const credential = '${secret}'\n`)
    const events = relocated(configRun(root), file)
    const result = resultOf(events)
    const directory = writeFolder(root, 'redacted', { events, result, files: configFiles() })
    const redactor = new Redactor()
    redactor.learn('credential', secret)
    const input = { directory, shown: 'redacted', source: 'run' as const, result, events, warnings: [], redactText: (text: string): string => redactor.redact(text) }
    const html = await buildReport(input)
    assert.ok(!html.includes(secret), 'redact before source enters markup')
    assert.ok(html.includes('{{credential}}'))
  })

  test('report source refuses a loaded test whose file itself is a symlink', async () => {
    const root = temporaryFolder()
    const outside = temporaryFolder()
    const secret = 'synthetic-loaded-link-value'
    mkdirSync(join(root, 'examples'))
    writeFileSync(join(outside, 'private.ts'), secret)
    symlinkSync(join(outside, 'private.ts'), join(root, file))
    const events = relocated(configRun(root), file)
    const result = resultOf(events)
    const directory = writeFolder(root, 'loaded-link', { events, result, files: configFiles() })
    const input = { directory, shown: 'loaded-link', source: 'run' as const, result, events, warnings: [], redactText: (text: string): string => text }
    assert.ok(!(await buildReport(input)).includes(secret))
  })

  for (const kind of ['hard-link', 'oversize', 'fifo', 'no-redactor', 'unbundled'] as const) {
    test(`report source withholds ${kind} test source while keeping its location`, async () => {
      const root = projectFolder()
      const outside = temporaryFolder()
      const secret = 'synthetic-bounded-source-value'
      const path = kind === 'hard-link' || kind === 'fifo' ? 'loaded.retest.ts' : file
      if (kind === 'hard-link') {
        writeFileSync(join(outside, 'private.ts'), secret)
        linkSync(join(outside, 'private.ts'), join(root, path))
      } else if (kind === 'fifo') {
        const made = spawnSync('mkfifo', [join(root, path)], { encoding: 'utf8' })
        assert.equal(made.status, 0, made.stderr)
      } else writeFileSync(join(root, path), `${secret}\n${kind === 'oversize' ? 'x'.repeat(1024 * 1024) : ''}`)
      const events = relocated(configRun(root), path).map((event): RetestEvent => {
        if (event.type !== 'test.started' || event.execution === undefined) return event
        return { ...event, file: path, execution: { ...event.execution, bundle: { sha256: 'b'.repeat(64), modules: kind === 'unbundled' ? [] : [{ path, sha256: 'a'.repeat(64) }] } } }
      })
      const result = resultOf(events)
      // The synthetic run selected this test file and recorded it in the bundle, except for the unbundled case.
      for (const selected of result.files) {
        selected.file = path
        for (const item of selected.tests) item.file = path
      }
      const directory = writeFolder(root, `bounded-${kind}`, { events, result, files: configFiles() })
      const input = { directory, shown: kind, source: 'run' as const, result, events, warnings: [], ...(kind === 'no-redactor' ? {} : { redactText: (text: string): string => text }) }
      const html = await buildReport(input)
      assert.ok(!html.includes(secret), 'refused source never enters markup')
      assert.ok(html.includes(`${path}:1:1`))
      assert.ok(!html.includes('class="code"'))
    })
  }
})

// Terminal, JSONL and HTML state the same outcome for the same run folder. For each folder below, the terminal report
// is what `inspect` prints from it, the JSONL facts are what `events.jsonl` says on its own, and the HTML facts are what
// the report shows and marks. Each run's own facts and each test's status must agree across all three.
describe('terminal, JSONL and HTML agree on a run folder', async () => {
  const agreementRoot = projectFolder()

  // Event sequences the shared fixtures lack: a skipped test, an inconclusive one, a run stopped by a signal, and a run
  // whose outcome a reporter changed after `run.finished`.
  function bodiesOf(events: readonly RetestEvent[]): EventBody[] {
    return events.map(({ schemaVersion: _version, runId: _run, sequence: _sequence, time: _time, elapsedMs: _elapsed, origin: _origin, ...body }) => body)
  }

  function skippedRun(): RetestEvent[] {
    const bodies = bodiesOf(passingRun(agreementRoot))
    const kept = bodies.filter((body) => !('testId' in body && body.testId === showsCount) && body.type !== 'run.finished')
    return stamp([
      ...kept,
      { type: 'test.finished', testId: showsCount, attemptId: 'attempt-2', session: 'page', status: 'skipped', durationMs: 0, assertionCount: 0 },
      { type: 'run.finished', status: 'passed', exitCode: 0, complete: true, counts: { passed: 1, failed: 0, error: 0, notRun: 0, inconclusive: 0, skipped: 1 }, durationMs: 1000 },
    ])
  }

  function inconclusiveRun(): RetestEvent[] {
    const failure = { class: 'evaluation_inconclusive' as const, message: 'The required AI check task-saved was undecided.' }
    const bodies = bodiesOf(passingRun(agreementRoot)).map((body): EventBody => {
      if (body.type === 'test.finished' && body.testId === savesTask) return { ...body, status: 'inconclusive', failure }
      if (body.type === 'run.finished') return { ...body, status: 'failed', exitCode: 1, counts: { passed: 1, failed: 0, error: 0, notRun: 0, inconclusive: 1 } }
      return body
    })
    return stamp(bodies)
  }

  function interruptedRun(): RetestEvent[] {
    const stoppedBy = { class: 'interrupted' as const, message: 'The run was interrupted by SIGINT.' }
    const bodies = bodiesOf(failingRun(agreementRoot)).filter((body) => !('testId' in body && body.testId === showsCount) && body.type !== 'run.finished')
    return stamp([
      ...bodies,
      { type: 'test.finished', testId: showsCount, attemptId: 'attempt-2', session: 'page', status: 'not_run', durationMs: 0, assertionCount: 0, failure: stoppedBy },
      { type: 'run.finished', status: 'interrupted', exitCode: 130, complete: false, counts: { passed: 0, failed: 1, error: 0, notRun: 1, inconclusive: 0 }, durationMs: 6000, failure: stoppedBy },
    ])
  }

  function changedOutcomeRun(): { events: RetestEvent[]; result: RunResult } {
    const failing = failingRun(agreementRoot)
    const broken = { class: 'reporting_failed' as const, message: 'The human reporter failed on the end of the run: disk full' }
    const events = stamp([...bodiesOf(failing), { type: 'run.outcome', status: 'error', exitCode: 2, complete: true, failure: broken }])
    return { events, result: { ...resultOf(failing), status: 'error', exitCode: 2, failure: broken } }
  }

  type Folder = { name: string; folder: string }

  function folders(): Folder[] {
    const finished = (name: string, events: RetestEvent[], files: Readonly<Record<string, Buffer | string>> = {}): Folder => ({ name, folder: writeFolder(agreementRoot, `agree-${name}`, { events, result: resultOf(events), files }) })
    const screenshot = { 'artifacts/saves-a-task-failure.png': png(8, 8) }
    const failing = failingRun(agreementRoot)
    const changed = changedOutcomeRun()
    const config = configRun(agreementRoot)
    return [
      ...(['frames', 'diagnostics'] as const).flatMap((kind) => [true, false].map((partial) => finished(`evaluation-${kind}-${partial ? 'partial' : 'complete'}`, extendedEvidenceRun(agreementRoot, kind, partial), { ...configFiles(), [evaluationFramePath]: png(8, 8), [evaluationDiagnosticsPath]: '{"console":{"records":[{"id":"c1","text":"saved context"}]}}' }))),
      finished('passed', passingRun(agreementRoot)),
      finished('failed', failing, screenshot),
      finished('action-failed', actionFailureRun(agreementRoot)),
      finished('browser-lost', lostBrowserRun(agreementRoot)),
      finished('cleanup-failed', cleanupFailureRun(agreementRoot), screenshot),
      finished('timed-out', timedOutRun(agreementRoot)),
      finished('not-launched', launchFailureRun(agreementRoot)),
      finished('not-collected', collectionFailureRun(agreementRoot)),
      finished('late-error', lateErrorRun(agreementRoot)),
      finished('skipped', skippedRun()),
      finished('inconclusive', inconclusiveRun()),
      finished('interrupted', interruptedRun(), screenshot),
      // The newest shape, which a reader built before this release refuses: a browser's engine and build, a screenshot's
      // source and run-clock time, and sessions on every record.
      finished('newest-shape', config),
      // A recorded run, one recording whole and, in the second, one the media process lost.
      finished('recorded', recordedRun(agreementRoot), { ...configFiles(), [recordingPath]: mp4() }),
      finished('recording-lost', recordedRun(agreementRoot, recordingRecord({ status: 'unavailable', gaps: [{ code: 'media_process_lost', message: 'The media process ended while this recording ran.' }] }))),
      { name: 'outcome-changed', folder: writeFolder(agreementRoot, 'agree-outcome-changed', { ...changed, files: screenshot }) },
      { name: 'cut-mid-test', folder: writeFolder(agreementRoot, 'agree-cut-mid-test', { events: failing.slice(0, failing.findIndex((event) => event.type === 'assertion.failed')) }) },
      { name: 'cut-before-the-end', folder: writeFolder(agreementRoot, 'agree-cut-before-the-end', { events: passingRun(agreementRoot).slice(0, -1) }) },
    ]
  }

  type RunFacts = { status: RunStatus; exitCode: number; complete: boolean }
  type Facts = { run: RunFacts | undefined; tests: Map<string, TestStatus | 'unfinished'> }

  function key(testId: string, variantKey: string | undefined): string {
    return variantKey === undefined ? testId : `${testId} [${variantKey}]`
  }

  function unescape(text: string): string {
    return text.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&#39;', "'").replaceAll('&#96;', '`').replaceAll('&amp;', '&')
  }

  function visibleNormalized(html: string): string {
    return unescape(html.replace(/<style>[\s\S]*?<\/style>/, '').replace(dataBlockPattern, '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ')
  }

  const testStatuses: readonly TestStatus[] = ['passed', 'failed', 'error', 'not_run', 'inconclusive', 'skipped']
  const runStatuses: readonly RunStatus[] = ['passed', 'failed', 'error', 'interrupted']

  function parseStatus(text: string): TestStatus {
    const status = testStatuses.find((candidate) => candidate === text)
    assert.ok(status !== undefined, `a test status: ${text}`)
    return status
  }

  function parseRunStatus(text: string): RunStatus {
    const status = runStatuses.find((candidate) => candidate === text)
    assert.ok(status !== undefined, `a run status: ${text}`)
    return status
  }

  /** What `events.jsonl` says on its own: the run's settled outcome, if it has one, and each test's last status. */
  function jsonlFacts(folder: string): Facts {
    const reading = readEvents(readFileSync(join(folder, eventsFile), 'utf8'))
    assert.ok(reading.ok)
    const settled = reading.events.findLast((event) => event.type === 'run.outcome') ?? reading.events.findLast((event) => event.type === 'run.finished')
    const tests = new Map<string, TestStatus | 'unfinished'>()
    for (const event of reading.events) {
      if (event.type === 'test.started') tests.set(key(event.testId, event.variantKey), 'unfinished')
      if (event.type === 'test.finished') tests.set(key(event.testId, event.variantKey), event.status)
    }
    const run = settled?.type === 'run.outcome' || settled?.type === 'run.finished' ? { status: settled.status, exitCode: settled.exitCode, complete: settled.complete } : undefined
    return { run, tests }
  }

  /** What the HTML report marks and shows: the run's outcome, and each test's status and evidence state by its id and variant. */
  function htmlFacts(html: string): Facts & { exitLine: string; testsLine: string; evidence: Map<string, string> } {
    const main = /<main data-run-id="[^"]*" data-status="([a-z]+)" data-exit-code="(\d+)" data-complete="(true|false)"/.exec(html)
    assert.ok(main !== null)
    const tests = new Map<string, TestStatus | 'unfinished'>()
    const evidence = new Map<string, string>()
    for (const match of html.matchAll(/data-test-id="([^"]*)"(?: data-variant-key="([^"]*)")? data-status="([a-z_]+)"(?: data-failure-class="[^"]*")? data-evidence="([a-z]+)"/g)) {
      const id = key(unescape(match[1] ?? ''), match[2] === undefined ? undefined : unescape(match[2]))
      tests.set(id, parseStatus(match[3] ?? ''))
      evidence.set(id, match[4] ?? '')
    }
    const text = visibleNormalized(html)
    const exitLine = /Retest run \S+ [^E]*?(Exit [^\n]*?) Tests /.exec(text)?.[1] ?? ''
    const testsLine = /Tests (.*?) (?:Checks|Host checks|AI checks|Diagnostics|Time) /.exec(text)?.[1] ?? ''
    return { run: { status: parseRunStatus(main[1] ?? ''), exitCode: Number(main[2]), complete: main[3] === 'true' }, tests, exitLine, testsLine, evidence }
  }

  /** The outcome data block a program reads, as `JSON.parse` reads it. */
  function dataBlock(html: string): unknown {
    const blocks = [...html.matchAll(dataBlockPattern)]
    assert.equal(blocks.length, 1, 'one outcome data block')
    return JSON.parse(blocks[0]?.[1] ?? '')
  }

  /** What the terminal report says, as `inspect` prints it: its Tests and Exit rows, and each test line's mark. */
  function terminalFacts(output: string): { exitLine: string; testsLine: string; lines: string[]; notRun: string[] } {
    const lines = plain(output).split('\n')
    const row = (label: string): string => lines.find((line) => line.startsWith(`  ${label} `))?.slice(label.length + 2).trim() ?? ''
    const notRunAt = lines.findIndex((line) => line === '  Not run')
    const notRun = notRunAt === -1 ? [] : lines.slice(notRunAt + 1).filter((line) => line.startsWith('    ')).map((line) => line.trim())
    return { exitLine: `Exit ${row('Exit')}`, testsLine: row('Tests'), lines, notRun }
  }

  const terminalMarks: Record<TestStatus, string> = { passed: '✓', failed: '✗', error: '!', not_run: '-', inconclusive: '?', skipped: '○', unsteady: '~' }

  for (const { name, folder } of folders()) {
    test(name, async () => {
      const read = readRunFolder(folder)
      const html = await reportOf(folder)
      const fromHtml = htmlFacts(html)
      const fromJsonl = jsonlFacts(folder)
      if (name.startsWith('evaluation-')) {
        const state = name.endsWith('partial') ? 'partial' : 'complete'
        assert.match(html, new RegExp(`data-evidence="${state}"`))
        assert.ok(visibleNormalized(html).includes('Judge verdict'))
        assert.ok(visibleNormalized(html).includes('frames_incomplete'))
        assert.ok(!visibleNormalized(html).includes('Screenshot frames-e1'))
        assert.ok(!visibleNormalized(html).includes('Screenshot diagnostics-e1'))
        if (name.includes('frames')) {
          assert.ok(visibleNormalized(html).includes('Frames frames-e1'))
          if (state === 'partial') {
            assert.ok(visibleNormalized(html).includes('frames were omitted by the evidence bound'))
            assert.ok(visibleNormalized(html).includes('pending-frame'))
            assert.ok(html.includes(`data-reference="${missingEvaluationFramePath}"`))
          }
        } else {
          assert.ok(visibleNormalized(html).includes('Diagnostics diagnostics-e1'))
          assert.ok(visibleNormalized(html).includes('saved context'))
          if (state === 'partial') assert.ok(visibleNormalized(html).includes('older diagnostic records were omitted'))
        }
      }
      const fake = fakeCli({ cwd: agreementRoot })
      assert.equal(await fake.cli(['inspect', relative(agreementRoot, folder)]), 0, fake.stderr.text)
      const fromTerminal = terminalFacts(fake.stdout.text)

      // The run: the HTML marks what the folder's result says, and shows the terminal's Exit and Tests rows word for word.
      assert.deepEqual(fromHtml.run, { status: read.result.status, exitCode: read.result.exitCode, complete: read.result.complete })
      assert.equal(fromHtml.exitLine, fromTerminal.exitLine)
      assert.equal(fromHtml.testsLine, fromTerminal.testsLine)
      // JSONL's own outcome, when the run wrote one, is the same; a run that never wrote one reads as incomplete.
      if (fromJsonl.run === undefined) assert.deepEqual({ status: fromHtml.run?.status, complete: fromHtml.run?.complete, exitCode: fromHtml.run?.exitCode }, { status: 'error', complete: false, exitCode: 2 })
      else assert.deepEqual(fromHtml.run, fromJsonl.run)

      // Each test: one status in all three.
      for (const result of read.result.files.flatMap((entry) => entry.tests)) {
        const id = key(result.testId, result.variantKey)
        assert.equal(fromHtml.tests.get(id), result.status, `${id} in the HTML`)
        const jsonl = fromJsonl.tests.get(id)
        if (jsonl === 'unfinished') assert.equal(result.status, 'error', `${id} started and never finished, so it is an error`)
        else if (jsonl === undefined) assert.equal(result.status, 'not_run', `${id} never started, so it did not run`)
        else assert.equal(jsonl, result.status, `${id} in events.jsonl`)
        const title = titleWithin(result.name, result.describePath)
        if (result.status === 'not_run') assert.ok(fromTerminal.notRun.some((line) => line.includes(title)), `${id} in the terminal's Not run list`)
        else if (jsonl !== 'unfinished') assert.ok(fromTerminal.lines.some((line) => line.startsWith(`    ${terminalMarks[result.status]} ${title}`)), `${id} as ${result.status} in the terminal`)
      }
      assert.equal(fromHtml.tests.size, read.result.files.flatMap((entry) => entry.tests).length, 'the HTML has one section for each test')

      // The data block states the folder's result and the evidence state each section shows, and nothing else.
      const { passed, failed, error, notRun, inconclusive, skipped } = read.result.counts
      assert.deepEqual(dataBlock(html), {
        version: 1,
        runId: read.result.runId,
        status: read.result.status,
        exitCode: read.result.exitCode,
        complete: read.result.complete,
        source: read.source,
        counts: { passed, failed, error, notRun, inconclusive, ...(skipped === undefined ? {} : { skipped }) },
        tests: read.result.files.flatMap((entry) => entry.tests).map((result) => ({
          testId: result.testId,
          name: result.name,
          ...(result.variantKey === undefined ? {} : { variantKey: result.variantKey }),
          status: result.status,
          ...(result.failure === undefined ? {} : { failureClass: result.failure.class }),
          evidence: fromHtml.evidence.get(key(result.testId, result.variantKey)),
        })),
      })
    })
  }
})
