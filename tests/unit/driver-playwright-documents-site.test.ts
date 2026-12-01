import assert from 'node:assert/strict'
import { test } from 'node:test'
import { sameSite } from '../../src/driver/playwright/network-documents.ts'

// Lane D7, review finding 8 (D150): a made-up document can read a field when the two are of one site, since both can set
// `document.domain` to their common domain. Without the public suffix list the rule errs only towards one site.

test('sibling hosts, a host within another, and one host are one site; another scheme, another domain and an IP are not', () => {
  assert.equal(sameSite('https://app.test', 'https://login.app.test/x'), true)
  assert.equal(sameSite('https://a.app.test', 'https://b.app.test'), true)
  assert.equal(sameSite('http://localhost:4173', 'http://login.localhost:4173/x'), true)
  assert.equal(sameSite('https://app.test:8443', 'https://app.test'), true, 'document.domain leaves the port out')
  assert.equal(sameSite('https://app.test', 'http://app.test'), false)
  assert.equal(sameSite('https://app.test', 'https://other.test'), false)
  assert.equal(sameSite('http://127.0.0.1:4173', 'http://localhost:4173'), false)
  assert.equal(sameSite('http://127.0.0.1:4173', 'http://127.0.0.1:9000/x'), true)
  assert.equal(sameSite('http://10.0.0.1', 'http://10.0.0.2'), false)
  assert.equal(sameSite('data:text/html,a', 'http://app.test'), false)
  // Two hosts under one public suffix of two labels count as one site: never a document missed, sometimes one too many.
  assert.equal(sameSite('https://a.example.co.uk', 'https://b.other.co.uk'), true)
})
