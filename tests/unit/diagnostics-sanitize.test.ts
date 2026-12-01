import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { isTokenSegment, sanitizeText, sanitizeUrl } from '../../src/diagnostics/sanitize.ts'

describe('sanitizeUrl', () => {
  test('removes credentials, and replaces a query and a fragment with a mark that says one was there', () => {
    assert.equal(sanitizeUrl('https://ada:hunter2@shop.example/cart?session=abc123#pay'), 'https://shop.example/cart?…#…')
    assert.equal(sanitizeUrl('http://127.0.0.1:4173/api/tasks'), 'http://127.0.0.1:4173/api/tasks')
    assert.equal(sanitizeUrl('http://127.0.0.1:4173/'), 'http://127.0.0.1:4173/')
  })

  test('replaces each token-bearing path segment, and keeps names and short ids', () => {
    assert.equal(sanitizeUrl('https://app.example/reset/9f8e7d6c5b4a39281706f5e4/confirm'), 'https://app.example/reset/…/confirm')
    assert.equal(sanitizeUrl('https://app.example/u/550e8400-e29b-41d4-a716-446655440000'), 'https://app.example/u/…')
    assert.equal(sanitizeUrl('https://app.example/t/eyJhbGciOi.eyJzdWIiOiIx.SflKxwRJSM'), 'https://app.example/t/…')
    assert.equal(sanitizeUrl('https://app.example/tasks/42/settings'), 'https://app.example/tasks/42/settings')
  })

  test('keeps only the media type of a data address, the origin of a blob, and the scheme of anything else', () => {
    assert.equal(sanitizeUrl('data:text/html;base64,PGgxPmhpPC9oMT4='), 'data:text/html,…')
    assert.equal(sanitizeUrl('blob:http://127.0.0.1:4173/9ea7284b-70b7-436e-9a5e-cee901563b16'), 'blob:http://127.0.0.1:4173/…')
    assert.equal(sanitizeUrl('about:blank'), 'about:blank')
    assert.equal(sanitizeUrl('javascript:alert(document.cookie)'), 'javascript:…')
    assert.equal(sanitizeUrl('not a url'), '…')
  })

  test('hides a long run of digits and a long name with no extension, and keeps a file name, a version and a date', () => {
    for (const token of ['4829137465019283', 'kQzPwRtYxVbNmLsDfGhJ', 'AbCdEfGhIjKlMnOp', 'a1b2c3d4e5f6g7h8', '550e8400-e29b-41d4-a716-446655440000']) {
      assert.equal(isTokenSegment(token), true, token)
    }
    for (const name of ['jquery-3.7.1.min.js', 'index-D4f8sK2l.js', '2026-10-03T12-00-00', '2026-10-03', 'v1.2.3', 'settings', '42']) {
      assert.equal(isTokenSegment(name), false, name)
    }
    assert.equal(sanitizeUrl('https://app.example/reset/4829137465019283'), 'https://app.example/reset/…')
    assert.equal(sanitizeUrl('https://app.example/invite/kQzPwRtYxVbNmLsDfGhJ'), 'https://app.example/invite/…')
    assert.equal(sanitizeUrl('https://app.example/magic/AbCdEfGhIjKlMnOp'), 'https://app.example/magic/…')
    assert.equal(sanitizeUrl('https://cdn.example/jquery-3.7.1.min.js'), 'https://cdn.example/jquery-3.7.1.min.js')
    assert.equal(sanitizeUrl('https://app.example/assets/index-D4f8sK2l.js'), 'https://app.example/assets/index-D4f8sK2l.js')
    assert.equal(sanitizeUrl('https://app.example/backups/2026-10-03T12-00-00'), 'https://app.example/backups/2026-10-03T12-00-00')
  })

  test('reads percent-escapes before it judges a segment, and keeps a secret placeholder readable', () => {
    assert.equal(isTokenSegment('correct%20horse%20battery%20staple'), true, 'a slug of several words is hidden too')
    assert.equal(isTokenSegment('%E0%A4%A'), false, 'a broken escape is read as written')
    assert.equal(sanitizeUrl('http://app.test/echo/{{password}}?q=1'), 'http://app.test/echo/{{password}}?…')
  })
})

describe('sanitizeText', () => {
  test('cleans every address in free text and keeps a stack frame line and column', () => {
    const stack = 'Error: boom\n    at throwFromScript (http://127.0.0.1:4173/app.js?token=abc123:4:9)\n    at https://ada:pw@cdn.example/lib.js#v2:10:1'
    assert.equal(sanitizeText(stack), 'Error: boom\n    at throwFromScript (http://127.0.0.1:4173/app.js?…:4:9)\n    at https://cdn.example/lib.js#…:10:1')
  })

  test('never reads a port as a line', () => {
    assert.equal(sanitizeText('fetch http://127.0.0.1:5000 failed'), 'fetch http://127.0.0.1:5000/ failed')
  })

  test('takes brackets in a query and an IPv6 host as part of the address, and leaves out the bracket that closes it', () => {
    assert.equal(sanitizeText('GET http://app.test/items?ids[]=1&access_token=abc123 failed'), 'GET http://app.test/items?… failed')
    assert.equal(sanitizeText('at load (http://[::1]:4173/app.js?token=abc123:4:9)'), 'at load (http://[::1]:4173/app.js?…:4:9)')
    assert.equal(sanitizeText('at f (http://app.test/a.js?list[0]=a&token=t:1:2)'), 'at f (http://app.test/a.js?…:1:2)')
    assert.equal(sanitizeText('[see http://app.test/x?y=1].'), '[see http://app.test/x?…].')
  })
})
