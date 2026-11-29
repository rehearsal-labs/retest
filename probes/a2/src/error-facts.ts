// What a Playwright error carries that a driver could read: its class, its name, its message, its own fields, and the
// call log Playwright attaches as `log` (a runtime field the public types do not declare).

import type { ErrorFacts } from './types.ts'
import { errors } from 'playwright'

export function describeError(error: unknown): ErrorFacts {
  if (!(error instanceof Error)) {
    return { constructorName: typeof error, name: 'not an Error', isTimeoutError: false, firstLine: String(error), message: String(error), ownKeys: [], log: null, hasAnsi: false, cause: null }
  }
  const log: unknown = Reflect.get(error, 'log')
  const lines = Array.isArray(log) && log.every((line): line is string => typeof line === 'string') ? log : null
  return {
    constructorName: error.constructor.name,
    name: error.name,
    isTimeoutError: error instanceof errors.TimeoutError,
    firstLine: error.message.split('\n')[0] ?? '',
    message: error.message,
    ownKeys: Object.getOwnPropertyNames(error),
    log: lines,
    hasAnsi: error.message.includes('\u001b['),
    cause: error.cause instanceof Error ? error.cause.message : error.cause === undefined ? null : String(error.cause),
  }
}
