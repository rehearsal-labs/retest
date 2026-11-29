// Reads Playwright's own protocol log (DEBUG=pw:protocol with DEBUG_FILE) for the input messages it wrote to the
// browser and whether the browser answered each. This is the count taken outside the page: a message in the log was
// handed to the browser's pipe, and an answer means the browser handled it.

import type { InputMessage } from './types.ts'
import { readFileSync } from 'node:fs'

const INPUT_METHODS = new Set([
  'Input.dispatchMouseEvent',
  'Input.dispatchKeyEvent',
  'Input.insertText',
  'Input.dispatchTouchEvent',
  'Input.dispatchTapEvent',
  'Input.dispatchWheelEvent',
  'Input.dispatchDragEvent',
  'Page.dispatchMouseEvent',
  'Page.dispatchKeyEvent',
  'Page.insertText',
  'Page.dispatchTapEvent',
  'Page.dispatchTouchEvent',
  'Page.dispatchWheelEvent',
  'DOM.setFileInputFiles',
  'Page.setFileInputFiles',
  'DOM.setInputFiles',
])

type Message = { id?: number; method?: string; params?: Record<string, unknown>; error?: { message?: string } }

function parseMessage(text: string): Message | undefined {
  try {
    const parsed: unknown = JSON.parse(text)
    return typeof parsed === 'object' && parsed !== null ? (parsed as Message) : undefined
  } catch {
    return undefined
  }
}

/** A WebKit message to a page's target travels inside `Target.sendMessageToTarget`, and its answer inside an event. */
function inner(message: Message): Message | undefined {
  const text = message.params?.message
  if ((message.method === 'Target.sendMessageToTarget' || message.method === 'Target.dispatchMessageFromTarget') && typeof text === 'string') return parseMessage(text)
  return undefined
}

export function readInputMessages(path: string): { messages: InputMessage[]; lines: number } {
  let text = ''
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    return { messages: [], lines: 0 }
  }
  const sent = new Map<number, InputMessage>()
  const lines = text.split('\n')
  for (const line of lines) {
    const sendAt = line.indexOf('SEND ► ')
    const receiveAt = line.indexOf('◀ RECV ')
    const stamp = /^(\d{4}-\d{2}-\d{2}T[\d:.]+Z)/.exec(line)?.[1] ?? ''
    if (sendAt >= 0) {
      const outer = parseMessage(line.slice(sendAt + 'SEND ► '.length))
      if (!outer) continue
      for (const message of [outer, inner(outer)]) {
        if (!message || typeof message.id !== 'number' || !message.method || !INPUT_METHODS.has(message.method)) continue
        const type = typeof message.params?.type === 'string' ? message.params.type : message.method.endsWith('insertText') ? 'text' : null
        sent.set(message.id, { id: message.id, method: message.method, type, sentAt: stamp, answered: false, answerError: null })
      }
    } else if (receiveAt >= 0) {
      const outer = parseMessage(line.slice(receiveAt + '◀ RECV '.length))
      if (!outer) continue
      for (const message of [outer, inner(outer)]) {
        if (!message || typeof message.id !== 'number') continue
        const known = sent.get(message.id)
        if (!known) continue
        known.answered = true
        known.answerError = message.error?.message ?? null
      }
    }
  }
  return { messages: [...sent.values()].sort((left, right) => left.id - right.id), lines: lines.length }
}
