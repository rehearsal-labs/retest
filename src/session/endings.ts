import type { Failure, FailureClass } from '../protocol/failures.ts'
import type { EndedSession, EndingKind, HolderEndReason, LastHolder } from './wire.ts'
import { refusal } from './wire.ts'

// How a session or a holder ended, in words, and the refusal a call naming a session that ended gets. The holder says
// it while it runs; the client says it from the holder's files once it has gone.

/**
 * How a session ended, as the end of a sentence.
 *
 * @example endingWords('lost') // 'its browser was lost'
 */
export function endingWords(ending: EndingKind): string {
  switch (ending) {
    case 'ended':
      return 'it was closed'
    case 'lost':
      return 'its browser was lost'
    case 'caller_silent':
      return 'nothing called it for its whole idle time'
    case 'held_too_long':
      return 'it was open for its whole hold'
    case 'stopped':
      return 'its session holder stopped'
    case 'run':
      return 'a retest run of this project closed it, so that the run starts the app server itself and never shares one with a session'
  }
}

/**
 * The refusal a call that names an ended session gets, with the failure class its ending has in an agent session: a
 * lost browser is `session_lost`, a silence or a hold that ran out is `timeout`, a stop is `interrupted`.
 *
 * @example endedSessionFailure({ id: 's1', app: 'web', ending: 'lost' }).details?.ended // 'lost'
 */
export function endedSessionFailure(ended: EndedSession): Failure {
  const kind: FailureClass = ended.ending === 'lost' ? 'session_lost' : ended.ending === 'caller_silent' || ended.ending === 'held_too_long' ? 'timeout' : ended.ending === 'stopped' || ended.ending === 'run' ? 'interrupted' : 'usage'
  return refusal(kind, `Session ${ended.id} has ended: ${endingWords(ended.ending)}.`, 'session-ended', { session: ended.id, ended: ended.ending })
}

/**
 * Why a holder ended, as the end of a sentence.
 *
 * @example holderEndWords('idle') // 'nothing called it for its idle time'
 */
export function holderEndWords(why: HolderEndReason): string {
  switch (why) {
    case 'last-session-ended':
      return 'its last session ended'
    case 'idle':
      return 'nothing called it for its idle time'
    case 'empty':
      return 'no session was opened in it'
    case 'stopped':
      return 'it was stopped'
    case 'failed':
      return 'it failed'
    case 'run':
      return 'a retest run of this project ended it'
  }
}

/**
 * What a call that needs a holder gets when none answers: the session it names ended, as the last holder's record
 * says; the holder died, and its sessions with it; or no holder runs.
 *
 * @example noHolderFailure(undefined, { kind: 'died', pid: 4242, startedAt }).details?.refused // 'holder-died'
 */
export function noHolderFailure(session: string | undefined, last: LastHolder | undefined): Failure {
  if (last?.kind === 'died') {
    const message = `The session holder for this project died (process ${last.pid}), and its sessions and their browsers ended with it. The next open starts a new one.`
    return refusal('session_lost', message, 'holder-died', { pid: last.pid, ...(session === undefined ? {} : { session }) })
  }
  const ended = session === undefined || last === undefined ? undefined : last.sessions.findLast((each) => each.id === session)
  if (ended !== undefined) return endedSessionFailure(ended)
  const named = session === undefined ? 'No session is open' : `There is no session ${session}`
  return refusal('usage', `${named}: no session holder runs for this project.`, 'no-holder', session === undefined ? {} : { session })
}
