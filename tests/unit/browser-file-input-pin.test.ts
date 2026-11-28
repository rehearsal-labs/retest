import type { FakeElement, FakePage } from './browser-fake-page.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { inputFilesFunction } from '../../src/browser/file-chooser.ts'
import { keyedObserveFunction } from '../../src/browser/page-scripts.ts'
import { isArray, isPlainObject } from '../../src/protocol/schema.ts'
import { FakeInput, FakeLabel, fakePage, oneElement } from './browser-fake-page.ts'

// The look a file input is readied by, held to one node as every pinned action's look is, in the shared page code every
// engine runs: a query pinned to the key a keyed look gave a node takes files only while its one match is that node,
// checked as the match the look keyed, before a label gives way to its control. The real engine runs it in
// tests/integration/agent-files.test.ts.

// A file input with no text of its own, as a keyed look reads one.
function fileInput(page: FakePage, testId: string): FakeInput {
  return Object.assign(new FakeInput(page.document, 'file', { 'data-testid': testId }), { childNodes: [], multiple: false })
}

// The key a keyed look of `element` alone gives it. One look per element, since a look lists its matches in document
// order, which on the fake page is the order its elements were made, and not the order a test passes them in.
function keyOf(page: FakePage, element: FakeElement): string {
  const answer = page.call(keyedObserveFunction, 100, 'read', [oneElement], element)
  const reads = isPlainObject(answer) ? answer['reads'] : undefined
  const read = isArray(reads) ? reads[0] : undefined
  const keys = isPlainObject(read) ? read['keys'] : undefined
  assert.ok(isArray(keys) && keys.length === 1, JSON.stringify(answer))
  return String(keys[0])
}

// The query of one element, pinned to `key`.
function pinned(key: string | undefined): unknown {
  return { ...oneElement, element: key }
}

test('the look is one self-contained function declaration', () => {
  const compiled: unknown = new Function(`return (${inputFilesFunction})`)()
  assert.equal(typeof compiled, 'function')
  assert.ok(inputFilesFunction.startsWith('function readyForFiles(query, ...elements)'))
})

test('a pinned look readies the input whose key it holds, answers moved for another in its place, and an unpinned look is as it was', () => {
  const page = fakePage()
  const first = fileInput(page, 'upload-1')
  const second = fileInput(page, 'upload-2')
  const secondKey = keyOf(page, second)
  assert.notEqual(keyOf(page, first), secondKey, 'two inputs have two keys')
  assert.deepEqual(page.call(inputFilesFunction, pinned(secondKey), second), { status: 'ready', multiple: false })
  assert.deepEqual(page.call(inputFilesFunction, pinned(secondKey), first), { status: 'moved' }, 'another input at its place takes nothing')
  assert.deepEqual(page.call(inputFilesFunction, oneElement, first), { status: 'ready', multiple: false })
})

test('a pinned look checks the label its look keyed, before the label gives way to its control', () => {
  const page = fakePage()
  const input = fileInput(page, 'attachment')
  const label = Object.assign(new FakeLabel(page.document, { 'data-testid': 'attachment-label' }), { childNodes: [] })
  label.control = input
  const labelKey = keyOf(page, label)
  const inputKey = keyOf(page, input)
  assert.notEqual(labelKey, inputKey)
  assert.deepEqual(page.call(inputFilesFunction, pinned(labelKey), label), { status: 'ready', multiple: false }, 'the label the look keyed gives its control')
  assert.deepEqual(page.call(inputFilesFunction, pinned(inputKey), label), { status: 'moved' }, 'a look that keyed the input finds a label in its place')
})
