import assert from 'node:assert/strict'
import { test } from 'node:test'
import { commandCapabilities } from '../../src/driver/capabilities.ts'
import { describeCommand } from '../../src/protocol/commands.ts'
import { layoutKeys, needsEveryKey, readPressKey } from '../../src/protocol/press-keys.ts'

// Every key Playwright names (lane D3, C-022): the keys parseKey takes stay as they are, read for every driver; the
// codes of Playwright's US layout, a modifier alone and Shift with a character are read as keys only a driver with
// extra.everyKey presses; anything else is refused in parseKey's words.

const field = { by: 'label', text: 'Search' } as const

test('a key every driver presses is read as before, and needs no capability of its own', () => {
  for (const text of ['Enter', 'a', 'A', 'é', 'Control+A', 'Shift+Tab', 'Meta+Shift+Z', 'Control++', 'PageDown']) {
    const read = readPressKey(text)
    assert.equal(read.ok && !read.key.every, true, text)
    assert.equal(needsEveryKey(text), false, text)
  }
})

test("every code of Playwright's US layout, a modifier alone and Shift with a character are keys of the Playwright driver", () => {
  assert.equal(layoutKeys.length, 111)
  for (const text of ['F1', 'F12', 'Insert', 'KeyA', 'Digit1', 'NumpadEnter', 'Backquote', 'ContextMenu', 'MediaPlayPause', 'Shift', 'ControlOrMeta', 'Shift+a', 'Shift+7', 'Shift+?', 'Control+F5', 'ControlOrMeta+KeyS', 'Alt+Shift', 'Shift++']) {
    assert.equal(needsEveryKey(text), true, text)
  }
  assert.deepEqual(readPressKey('Control+Shift+F5'), { ok: true, key: { every: true, written: 'Control+Shift+F5', held: ['Control', 'Shift'] } })
  assert.deepEqual(readPressKey('Meta'), { ok: true, key: { every: true, written: 'Meta', held: [] } })
})

test("a key neither takes is refused in parseKey's words, so a misspelt key reads as it always did", () => {
  for (const text of ['Entr', 'F13', 'enter', 'keyA', 'Ctrl+a', 'Shift+Shift', 'Control+ControlOrMeta', 'Shift+é', 'Shift+ ', ' ', '', '\n', 'KeyA+KeyB']) {
    const read = readPressKey(text)
    assert.equal(read.ok, false, JSON.stringify(text))
    if (!read.ok) assert.equal(read.failure.class, 'usage')
  }
  const misspelt = readPressKey('Entr')
  assert.match(misspelt.ok ? '' : misspelt.failure.message, /^press\(\) takes a named key \(Enter, Tab, .* received "Entr"\.$/)
})

test('a press needs extra.everyKey for a key only the Playwright driver presses, and extra.inputDelay for a delay', () => {
  assert.deepEqual(commandCapabilities({ kind: 'press', locator: field, key: 'Enter' }), ['press'])
  assert.deepEqual(commandCapabilities({ kind: 'press', key: 'F1' }), ['press', 'extra.everyKey'])
  assert.deepEqual(commandCapabilities({ kind: 'press', locator: field, key: 'Shift+a', delay: 50 }), ['press', 'extra.everyKey', 'extra.inputDelay'])
  assert.deepEqual(commandCapabilities({ kind: 'press', key: 'Tab', delay: 0 }), ['press', 'extra.inputDelay'])
})

test('a press with a delay says itself as the test wrote it', () => {
  assert.equal(describeCommand({ kind: 'press', locator: field, key: 'F1', delay: 50 }), "getByLabel('Search').press('F1', { delay: 50 })")
  assert.equal(describeCommand({ kind: 'press', key: 'Insert' }), "page.keyboard.press('Insert')")
})

test("text typed on the page's keyboard is named by its length, never by its text, as the step's record names it", () => {
  assert.equal(describeCommand({ kind: 'press', key: 'Sup3r-s3cret!!', typed: 'keys', delay: 200 }), 'page.keyboard.type(text of 14 characters, { delay: 200 })')
  assert.equal(describeCommand({ kind: 'press', key: 'é', typed: 'text' }), 'page.keyboard.insertText(text of 1 character)')
  assert.equal(describeCommand({ kind: 'press', key: 'Shift', stroke: 'down' }), "page.keyboard.down('Shift')")
})
