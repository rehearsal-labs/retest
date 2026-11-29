import type { ResolvedFill } from '../../browser/contract.ts'
import type { CommandResult } from '../../protocol/commands.ts'
import type { Call } from './call.ts'
import type { PageSession } from './session.ts'
import { notBuilt } from './not-built.ts'

// Lane B6, secrets (R1): typing a secret, the last check of the place at the moment of typing, the guard on keys, and
// Playwright's own outputs kept shut around it. Not built yet: a fill that carries a secret, or that is bound to the
// origins it may be typed on, is refused by name, so no secret's value reaches Playwright until this lane is done.
//
// What the foundation already keeps shut, in runtime.ts and library.ts: no trace, no HAR and no video is ever started;
// `pw:` entries are taken out of DEBUG before Playwright loads; the browser starts with the old drivers' environment,
// every hidden variable left out; and no Playwright message goes into a failure whole (errors.ts).

/** Whether a fill is this lane's: it carries a secret, or is bound to the origins it may be typed on. */
export function isSecretFill(command: ResolvedFill): boolean {
  return command.secret !== undefined || command.allowedOrigins !== undefined
}

/** A fill that carries a secret: not built yet, and nothing is typed. */
export function fillSecret(_session: PageSession, _command: ResolvedFill, _call: Call): Promise<CommandResult> {
  return Promise.resolve({ ok: false, failure: notBuilt('fill() with a secret or a code') })
}
