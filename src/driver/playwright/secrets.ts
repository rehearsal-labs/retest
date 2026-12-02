import type { ResolvedFill } from '../contract.ts'
import type { CommandResult } from '../../protocol/commands.ts'
import type { Failure } from '../../protocol/failures.ts'
import type { LocatorRecipe } from '../../protocol/locator.ts'
import type { Call } from './call.ts'
import type { Arming, Between, RefusedArming } from './guard.ts'
import type { ElementHandle, Frame, Locator } from './library.ts'
import type { MadeUpReader } from './network-documents.ts'
import type { PageSession } from './session.ts'
import { originAndPath } from '../../shared/page-url.ts'
import { describeLocator } from '../../protocol/locator.ts'
import { reachAdviceFor, unreachedFailure, unreachedReasons } from '../../protocol/real-input.ts'
import { ruleRefusal } from '../../protocol/rules.ts'
import { codePlaceholderName } from '../../protocol/inbox.ts'
import { madeUpReaderCheck, secretPlaceholder, type MadeUpReaderKind } from '../../protocol/secret.ts'
import { StoppedBetweenKeys, stoppedTyping, typeKeyByKey } from './actions-key-by-key.ts'
import { untakenText } from './actions-text-held.ts'
import { stillOneMatch } from './actions.ts'
import { DeadlineReached } from './call.ts'
import { armingFailure, runGuarded } from './guard.ts'
import { locate } from './locators.ts'
import { documentsOf } from './network-documents.ts'
import { foundField, readFields } from './pictures-fields.ts'

// Lane B6, secrets (R1): a fill that carries a secret, or that is bound to the origins it may be typed on. The runner
// reads the secret's value and decides where it may go; the driver is handed the text and those origins, and checks the
// place again at the moment of typing, since only it can see that moment.
//
// How a secret is typed, on Chromium, Firefox and WebKit alike (DECISIONS.md D27 to D30):
// 1. While the main frame is opening another document, nothing is looked at: the field is looked for in the document
//    that arrives, whose origin decides.
// 2. The look finds exactly one field, and Playwright's own checks, run in its own world, find it visible, enabled and
//    editable.
// 3. One query of the field's own document, in one task, checks its origin against the origins the text is bound to,
//    checks that the guard on typing is in place there, focuses the field, selects what it holds, checks that the focus
//    stayed on it, and arms the guard. From then until the text is in, the document is held: a navigation the page
//    starts to another document is cancelled, and the typing with it.
// 4. The text goes in with `page.keyboard.insertText`, the one Playwright call that writes the value into no error and
//    no log line. Never `locator.fill` or `pressSequentially`: both put the value in every failed action's message.
// 5. One more query reads what the guard saw: the text reached the field, another element would have taken it, the
//    page set off for another document, or a frame the focus moved into stopped it.
// 6. A field the guard saw change at its input event took the text. Any other is read back and compared in Retest's own
//    process, and the fill is done when it holds the text. A failure says whether the field is empty, never what it
//    holds or how long that is.
//
// A secret is refused where the guard is not in place: a document the page rewrote with `document.open()`, which erases
// the guard's listeners, and a document the guard cannot be reached in. It is refused where a document a made-up
// response served can read the field, or one Retest cannot tell from such a document (`madeUpRefusal` below, D117). The
// fill's record names the secret, never the text or its length; the runner writes it. What Playwright itself could write
// is kept shut elsewhere: no trace, HAR or video is started (runtime.ts), `pw:` entries leave `DEBUG` before Playwright
// loads (library.ts), and only the first line of a Playwright error, its addresses cut, goes into a failure, which the
// runner redacts (errors.ts).

/** Whether a fill is this lane's: it carries a secret, or is bound to the origins it may be typed on. */
export function isSecretFill(command: ResolvedFill): boolean {
  return command.secret !== undefined || command.allowedOrigins !== undefined
}

const firstPauseMs = 20
const longestPauseMs = 200

/**
 * A fill that carries a secret or is bound to origins: the text typed into the field only if, at the moment of typing,
 * the field's document is on one of those origins and the guard on typing is in place there.
 */
export async function fillSecret(session: PageSession, command: ResolvedFill, call: Call): Promise<CommandResult> {
  const recipe = command.locator
  for (let attempt = 0; ; attempt += 1) {
    const opening = await whileOpening(session, recipe, call)
    if (opening !== undefined) return { ok: false, failure: opening }
    const located = locate(session.page, recipe)
    if (!located.ok) return located
    const found = await stillOneMatch(session, located, recipe, call)
    // A look the page's next document held until the time ran out is refused by the fill's own wait, in its own words.
    if (!found.ok && found.failure.details?.['check'] === 'navigation') continue
    if (!found.ok) return found
    const unready = await awaitEditable(located.locator, recipe, call)
    if (unready !== undefined) return { ok: false, failure: unready }
    // A document the page began to open meanwhile decides where the text may go, so the field is looked for there.
    if (session.navigation.opening() !== undefined) continue
    const madeUp = await madeUpRefusal(session, command, located.locator, call)
    if (madeUp !== undefined) return { ok: false, failure: madeUp }
    const typed = await runGuarded(session, call, armingOf(command, located.locator), async (between) => {
      const frame = await fieldFrame(session, command.locator, located.locator, call)
      // Lane D7, D150: from this moment no route serves a made-up document of the field's site to this page's group of
      // windows, and the made-up check is asked again, at the moment of typing, as the origin check is.
      const withdraw = await documentsOf(session.context, session.onListenerError).secretTyped(session.page, frame, command.secret ?? codePlaceholderName)
      const late = await madeUpRefusal(session, command, located.locator, call)
      if (late !== undefined) {
        withdraw()
        throw new RefusedAtTyping(late)
      }
      // The field the guard armed is read for the pixel policy just before the first key, and from the last key on, read
      // again and again while the policy asks. A secret typed key by key (pressSequentially) is read the same way, before
      // its first character and from its last on, so its frames follow the fill's rule. The page's looks are told what
      // is typed, by digest, so a field the browser later puts it back into is found.
      const typedSecret = { text: command.value, secret: command.secret ?? codePlaceholderName, origins: command.allowedOrigins }
      const watched = await foundField(session, { locator: located.locator, frame: async () => frame }, typedSecret, call)

      try {
        return await call.handOver(() => session.navigation.delivering(call.commandToken, () => insertSecret(session, command, call, between)))
      } finally {
        if (watched !== undefined) readFields(session, watched)
      }
    }).catch((error: unknown) => {
      if (error instanceof RefusedAtTyping) return { ok: false as const, failure: error.failure }
      // Lane R3: a secret typed key by key that the field could take no more of, named by its placeholder alone.
      if (error instanceof StoppedBetweenKeys) return { ok: false as const, failure: stoppedTyping(error, { into: describeLocator(recipe), text: { secret: shownOf(command.secret) } }) }
      throw error
    })
    if (typed.ok) {
      // A field the guard did not see change is read back, compared here and never shown (actions-text-held.ts).
      // An empty text sends nothing at all: the runner refuses an empty secret, and an empty text bound to origins types none.
      const untaken = command.value === '' ? undefined : await untakenText(session, call, { recipe, located: located.locator, value: command.value, kind: { bound: true, secret: command.secret }, guard: typed.guard, fieldInput: typed.fieldInput })
      return untaken === undefined ? { ok: true, kind: 'fill', page: typed.page ?? found.page } : { ok: false, failure: untaken }
    }
    // A field the page removed between the look and the arming is looked for again while time is left.
    if (typed.failure.details?.['guard'] !== 'unreached' || call.deadline.reached) return typed
    await call.pause(Math.min(firstPauseMs * 2 ** attempt, longestPauseMs))
  }
}

// A made-up document that could read the field, found by the check asked again at the moment of typing (D150).
class RefusedAtTyping extends Error {
  readonly failure: Failure
  constructor(failure: Failure) {
    super(failure.message)
    this.failure = failure
  }
}

// The text goes in with insertText alone: at once for a fill, or one character at a time for pressSequentially, each
// `delay` milliseconds after the last (lane D3, C-023), and never through Playwright's own typing. Key by key, the guard
// is asked before each character after the first whether the field may still take it (lane R3).
async function insertSecret(session: PageSession, command: ResolvedFill, call: Call, between: Between): Promise<void> {
  if (command.sequentially !== true) return call.within(session.page.keyboard.insertText(command.value))
  const send = (character: string): Promise<void> => call.within(session.page.keyboard.insertText(character))
  await typeKeyByKey({ characters: [...command.value], between, call, pauseMs: command.delay ?? 0, send })
}

// A fill selects what the field holds first; pressSequentially types at the caret, so the field keeps it.
function armingOf(command: ResolvedFill, locator: Locator): Arming {
  return {
    recipe: command.locator,
    locator,
    action: command.sequentially === true ? 'type' : 'fill',
    // Key by key, a document bound to origins is held until the field heard every character (lane R3).
    ...(command.sequentially === true ? { texts: [...command.value].length } : {}),
    focus: true,
    origins: command.allowedOrigins,
    secret: command.secret,
    multiline: /[\n\r]/.test(command.value),
    refusal: secretRefusal,
  }
}

/**
 * Refuses a secret where a document a made-up response served can read the field (R1, D84, D117; SURFACE.md C-040,
 * C-042, C-158): the field's own document, any document of its origin in the page's frames, and the same in each page
 * along the page's chain of openers, or a document Retest cannot tell from a made-up one. Lane B4 answers it through
 * `session.madeUpReader` (network-documents.ts). A real page that runs a script a made-up response served is not refused.
 */
async function madeUpRefusal(session: PageSession, command: ResolvedFill, field: Locator, call: Call): Promise<Failure | undefined> {
  const madeUpReader = session.madeUpReader
  if (madeUpReader === undefined) return undefined
  const reader = await call.within(madeUpReader(await fieldFrame(session, command.locator, field, call)))
  if (reader === undefined) return undefined
  const shown = shownOf(command.secret)
  // The facts the runner words the refusal from (lane C4): which document, and its address, redacted with the failure.
  return {
    class: 'not_actionable',
    message: `Retest did not type ${shown} into ${describeLocator(command.locator)}: a document a made-up response served can read the field.`,
    details: { rule: 'R1', check: madeUpReaderCheck, reader: readerKind(reader), address: addressOf(reader), inputSent: false },
  }
}

// The frame whose document holds the field: the page's own for a field outside any frame, or the one its element is in.
// Undefined when the element went meanwhile, so every document of the page and its openers counts.
async function fieldFrame(session: PageSession, recipe: LocatorRecipe, field: Locator, call: Call): Promise<Frame | undefined> {
  if (recipe.frame === undefined || recipe.frame.length === 0) return session.page.mainFrame()
  let element: ElementHandle
  try {
    element = await call.within(field.elementHandle({ timeout: call.deadline.commandTimeoutMs }))
  } catch (error) {
    if (error instanceof DeadlineReached || call.signal?.aborted === true) throw error
    return undefined
  }
  try {
    return (await call.within(element.ownerFrame())) ?? undefined
  } finally {
    await element.dispose().catch(() => undefined)
  }
}

// Which document can read the field, as `details.reader` names it: a reason Retest cannot tell first, then whose it is.
function readerKind(reader: MadeUpReader): MadeUpReaderKind {
  if (reader.untold === 'served-before') return 'served-before'
  if (reader.untold === 'unanswered') return 'untold'
  if (reader.untold === 'service-worker' || reader.untold === 'created' || reader.untold === 'site-worker') return reader.untold
  const kinds = { field: 'field', frame: 'frame', opener: 'opener', opened: 'popup', related: 'by-name' } as const
  return kinds[reader.whose]
}

function addressOf(reader: MadeUpReader): string {
  const parsed = URL.parse(reader.url)
  return parsed === null || parsed.origin === 'null' ? reader.url : originAndPath(parsed)
}

// How a fill names what it types: a secret by its placeholder, anything else as the text.
function shownOf(secret: string | undefined): string {
  return secret === undefined ? 'the text' : secretPlaceholder(secret)
}

/** Why the guard refused to arm for a secret, before anything was typed. */
function secretRefusal(refused: RefusedArming, arming: Arming): Failure {
  const recipe = recipeOf(arming)
  const field = describeLocator(recipe)
  const shown = shownOf(arming.secret)
  switch (refused.status) {
    case 'absent':
      return {
        class: 'not_actionable',
        message: `Could not fill ${field} with ${shown}: Retest could not reach its guard on typing in the field's document, as when the page removes the field or rewrites the document. Retest did not type ${shown}.`,
        details: { rule: 'R1', guard: 'unreached', inputSent: false },
      }
    case 'erased':
      return {
        class: 'not_actionable',
        message: `Could not fill ${field} with ${shown}: the page rewrote its document with document.open(), which removes Retest's guard on typing from it. Retest does not type ${shown} into such a document, and did not type it.`,
        details: { rule: 'R1', guard: 'erased', inputSent: false },
      }
    case 'unheld':
      return {
        class: 'not_actionable',
        message: `Could not fill ${field} with ${shown}: this browser cannot keep the page where it is while Retest types, so Retest did not type ${shown}.`,
        details: { rule: 'R1', guard: 'unheld', inputSent: false },
      }
    case 'one-line': {
      const value = arming.secret === undefined ? 'a line break' : `${shown}, which has a line break`
      return {
        class: 'unsupported',
        message: `Could not fill ${field} with ${value}: it is ${refused.field}, which holds one line. Use a textarea for text with \\n or \\r.`,
        details: { field: refused.field },
      }
    }
    case 'not-a-field':
      return {
        class: 'unsupported',
        message: `Could not fill ${field} with ${shown}: it is ${refused.field}, and fill types into a textarea, an input of type text, search, email, url, tel, password or number, or an element a person can type into.`,
        details: { field: refused.field },
      }
    case 'read-only':
      // A read-only field holds Playwright's own fill back the same way, so no rule names it (D151).
      return { class: 'not_actionable', message: `Could not fill ${field} with ${shown}: it is read-only.`, details: { check: 'editable', inputSent: false } }
    case 'unfocused':
      return ruleRefusal('R7', {
        class: 'not_actionable',
        happened: `Could not fill ${field} with ${shown}: the keyboard focus moved to ${refused.focus} before Retest typed. Retest did not type ${shown}.`,
        todo: reachAdviceFor('focused'),
        details: { check: 'focused', focus: refused.focus, inputSent: false },
      })
    default:
      return armingFailure(refused, arming)
  }
}

function recipeOf(arming: Arming): LocatorRecipe {
  if (arming.recipe === undefined) throw new Error('Retest armed a secret fill without its field')
  return arming.recipe
}

/**
 * Waits while the main frame opens another document, within the fill's time, since a fill never types into a document
 * about to be replaced; once the time is up, fails naming the address.
 */
async function whileOpening(session: PageSession, recipe: LocatorRecipe, call: Call): Promise<Failure | undefined> {
  for (;;) {
    const opening = session.navigation.opening()
    if (opening === undefined) return undefined
    if (call.deadline.reached) {
      const parsed = URL.parse(opening)
      const address = parsed === null ? opening : originAndPath(parsed)
      const waitedMs = call.deadline.budgetMs
      return {
        class: 'not_actionable',
        message: `Could not fill ${describeLocator(recipe)} within ${waitedMs} ms: the page was still opening ${address}, and Retest does not fill in a document about to be replaced.`,
        details: { check: 'navigation', url: address, waitedMs },
      }
    }
    call.signal?.throwIfAborted()
    await call.pause(firstPauseMs)
  }
}

type FieldState = 'ready' | 'hidden' | 'disabled' | 'read-only'

const unreadyChecks: Readonly<Record<Exclude<FieldState, 'ready'>, 'visible' | 'enabled' | 'editable'>> = { hidden: 'visible', disabled: 'enabled', 'read-only': 'editable' }

/**
 * Waits until Playwright's own checks find the field visible, enabled and editable, within the fill's time, as
 * Playwright's fill waits (V5); `insertText` itself waits for nothing. A field that is no field at all is left to the
 * arming, which names what it is.
 */
async function awaitEditable(field: Locator, recipe: LocatorRecipe, call: Call): Promise<Failure | undefined> {
  let last: Exclude<FieldState, 'ready'> | undefined
  for (let attempt = 0; ; attempt += 1) {
    call.signal?.throwIfAborted()
    const finalLook = call.deadline.reached
    let state: FieldState
    try {
      state = await fieldState(field, call)
    } catch (error) {
      // A look the time cut short at the end keeps what the looks before it saw.
      if (error instanceof DeadlineReached && last !== undefined) return unready(recipe, last, call)
      throw error
    }
    if (state === 'ready') return undefined
    last = state
    if (finalLook) return unready(recipe, state, call)
    await call.pause(Math.min(firstPauseMs * 2 ** attempt, longestPauseMs))
  }
}

function unready(recipe: LocatorRecipe, state: Exclude<FieldState, 'ready'>, call: Call): Failure {
  const check = unreadyChecks[state]
  const waitedMs = call.deadline.budgetMs
  return unreachedFailure({ action: `fill ${describeLocator(recipe)}`, check, said: unreachedReasons[check], covered: false, waitedMs, details: { check, waitedMs, inputSent: false } })
}

async function fieldState(field: Locator, call: Call): Promise<FieldState> {
  const timeout = call.deadline.commandTimeoutMs
  if (!(await call.within(field.isVisible()))) return 'hidden'
  if (!(await call.within(field.isEnabled({ timeout })))) return 'disabled'
  try {
    return (await call.within(field.isEditable({ timeout }))) ? 'ready' : 'read-only'
  } catch (error) {
    if (isNoField(error)) return 'ready'
    throw error
  }
}

// Playwright 1.65.1's words for an element that is not a field, which the arming refuses by name.
function isNoField(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /Element is not an <input>, <textarea>/.test(message.split('\n')[0] ?? '')
}
