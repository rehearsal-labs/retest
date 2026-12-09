import type { TextPattern } from './locator.ts'
import type { Schema } from './schema.ts'
import { textPatternSchema } from './locator.ts'
import { s } from './schema.ts'

// `toHaveSent`'s records: the requests a page, or every page of its browser context, sent since it opened, and what the
// check asks of one. A look carries each request redacted as page text is. The rule is in src/assertions/sent-check.ts.

/** How many characters of a body a look carries. A longer body is cut and ends with `…`, so no object or text matches it. */
export const sentBodyLimit = 65536

/** A request a page sent, as a look carries it: `status` once its answer came, and `failed` the reason it got none. */
export type SentRequest = { method: string; url: string; headers: Record<string, string>; body?: string; status?: number; failed?: string }

/** What `toHaveSent` asks of a request: methods and header names in any case, `body.json` the JSON the body must hold. */
export type SentMatch = {
  method?: string[]
  url: string | TextPattern
  query?: Record<string, string>
  headers?: Record<string, string>
  body?: { json: string } | { text: string } | { pattern: TextPattern }
  status?: number[]
  times?: number
}

const texts = s.record(s.string())
const bodySchema = s.union([s.object({ json: s.string() }), s.object({ text: s.string() }), s.object({ pattern: textPatternSchema })])
export const sentRequestSchema: Schema<SentRequest> = s.object({ method: s.string(), url: s.string(), headers: texts, body: s.optional(s.string()), status: s.optional(s.number({ integer: true })), failed: s.optional(s.string()) })
export const sentMatchSchema: Schema<SentMatch> = s.object({
  method: s.optional(s.array(s.string())),
  url: s.union([s.string(), textPatternSchema]),
  query: s.optional(texts),
  headers: s.optional(texts),
  body: s.optional(bodySchema),
  status: s.optional(s.array(s.number({ integer: true }))),
  times: s.optional(s.number({ integer: true, min: 0 })),
})
