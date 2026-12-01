import type { Failure } from '../../protocol/failures.ts'
import type { Call } from './call.ts'
import type { ArmAnswer, Between } from './guard.ts'
import { DeadlineReached } from './call.ts'

// Lane R3 (review 3, findings 3 and 10): text typed key by key goes one character at a time in Retest's own loop, a
// secret's with `insertText`, any other text with Playwright's keyboard. Before each character after the first the guard
// says whether the field may still take it. A page that set off for another document, moved the keyboard focus away from
// the field or replaced its document stops the typing at that character, and nothing more is sent; so does the time
// running out, with at most the character in hand still going. The failure says how many characters went, never which.

/** Typing key by key that stopped before its last character: how many went, and what the guard answered, if it did. */
export class StoppedBetweenKeys extends Error {
  readonly typed: number
  /** Undefined when the time ran out, or the run stopped, as a character went. */
  readonly answer: ArmAnswer | undefined

  constructor(typed: number, answer: ArmAnswer | undefined, options?: ErrorOptions) {
    super(`Retest stopped typing after ${typed} characters.`, options)
    this.name = 'StoppedBetweenKeys'
    this.typed = typed
    this.answer = answer
  }
}

/** One run of typing key by key: the characters, the guard's word between them, and how each goes. */
export type KeyByKey = {
  readonly characters: readonly string[]
  readonly between: Between
  readonly call: Call
  /** A wait before each character after the first, as a secret's `delay`; Playwright's keyboard holds its own. */
  readonly pauseMs: number
  readonly send: (character: string) => Promise<void>
}

/**
 * Sends the characters one by one, asking the guard before each after the first, and throws `StoppedBetweenKeys` when
 * it says no, or when the time runs out after the first went.
 *
 * @example await typeKeyByKey({ characters: [...'pin'], between, call, pauseMs: 0, send: (character) => call.within(keyboard.type(character)) })
 */
export async function typeKeyByKey({ characters, between, call, pauseMs, send }: KeyByKey): Promise<void> {
  for (const [index, character] of characters.entries()) {
    if (index > 0) {
      if (pauseMs > 0) await call.pause(pauseMs)
      const answer = await between.next()
      if (answer.status !== 'ready') throw new StoppedBetweenKeys(index, answer)
    }
    try {
      await send(character)
    } catch (error) {
      if (index === 0 || !(error instanceof DeadlineReached || call.signal?.aborted === true)) throw error
      throw new StoppedBetweenKeys(index, undefined, { cause: error })
    }
  }
}

/** Where the typing went, for its failure: the element as the test named it, or the page's keyboard. */
export type TypedWhere = {
  readonly into: string | undefined
  /** A secret by its placeholder, whose length is never told; plain text by how many characters it has. */
  readonly text: { readonly secret: string } | { readonly characters: number }
}

/**
 * The failure of typing that stopped between keys: its outcome is unknown, since part of the text went. It says how
 * many characters went, never which, and for a secret never how many it has.
 *
 * @example stoppedTyping(new StoppedBetweenKeys(3, { status: 'unfocused', focus: '<input id="b">' }), { into: "getByTestId('pin')", text: { secret: '{{pin}}' } }).message
 * // "Retest typed 3 characters of {{pin}} into getByTestId('pin'), then the keyboard focus moved to <input id=\"b\">. Retest typed no more."
 */
export function stoppedTyping(stopped: StoppedBetweenKeys, { into, text }: TypedWhere): Failure {
  const { typed, answer } = stopped
  const went = 'secret' in text ? `${typed} ${typed === 1 ? 'character' : 'characters'} of ${text.secret}` : `${typed} of the ${text.characters} characters`
  const where = into === undefined ? "on the page's keyboard" : `into ${into}`
  const shown = 'secret' in text ? {} : { characters: text.characters }
  if (answer === undefined) {
    return {
      class: 'outcome_unknown',
      message: `Retest typed ${went} ${where} before the time ran out, and the next character may have gone too. Retest typed no more.`,
      details: { typed, ...shown, stopped: 'time', inputSent: true },
    }
  }
  if (answer.status === 'leaving') {
    return {
      class: 'outcome_unknown',
      message: `Retest typed ${went} ${where}, then the page set off for ${answer.origin}. Retest typed no more.`,
      details: { typed, ...shown, stopped: 'leaving', origin: answer.origin, inputSent: true },
    }
  }
  if (answer.status === 'unfocused') {
    return {
      class: 'outcome_unknown',
      message: `Retest typed ${went} ${where}, then the keyboard focus moved to ${answer.focus}. Retest typed no more.`,
      details: { typed, ...shown, stopped: 'focus', focus: answer.focus, inputSent: true },
    }
  }
  const replaced = into === undefined ? "the page's document" : "the field's document"
  return {
    class: 'outcome_unknown',
    message: `Retest typed ${went} ${where}, then ${replaced} was replaced. Retest typed no more.`,
    details: { typed, ...shown, stopped: 'document', inputSent: true },
  }
}
