import type { RunOptions } from '@rehearsal-labs/retest/runner'
import { chrome, defineConfig } from '@rehearsal-labs/retest'

// A strict run counts only clean proof: `strict` in the config, and the same switch a program passes in RunOptions. The
// old name is gone, with no alias.
export const accepted = defineConfig({ apps: { web: chrome({ baseUrl: 'http://127.0.0.1:4173' }) }, strict: true })
export const fromHost: Pick<RunOptions, 'strict'> = { strict: true }

export const wordForStrict = defineConfig({ apps: { web: chrome() }, strict: 'yes' }) // type-error TS2322 Type 'string' is not assignable to type 'boolean | undefined'
export const oldName = defineConfig({ apps: { web: chrome() }, failOnWarnings: true }) // type-error TS2353 Object literal may only specify known properties
