import type { DialogAnswered, DialogType } from '../protocol/dialogs.ts'
import type { Failure } from '../protocol/failures.ts'
import { unwaitedDialogMessage, unwaitedDialogSentence } from '../protocol/dialogs.ts'

// What a driver tells the runner of the dialogs a page opens, and the failures of a command a dialog held.

/**
 * A JavaScript dialog as the page showed it: the id the page gave it, its kind, its text and a prompt's default, as the
 * page wrote them. Both are page text, which the parent redacts before anything records them.
 */
export type OpenedDialog = { readonly id: string; readonly type: DialogType; readonly message: string; readonly defaultValue: string }

/** A wait for the page's next dialog: the dialog, or why none came. */
export type DialogWait = { readonly ok: true; readonly dialog: OpenedDialog } | { readonly ok: false; readonly failure: Failure }

/** A page armed for its next dialog, with the wait for it; or why it cannot be armed. */
export type DialogArming = { readonly ok: true; readonly opened: Promise<DialogWait> } | { readonly ok: false; readonly failure: Failure }

/** How the test answers a dialog: accepted, with the text a prompt takes, or dismissed. */
export type DialogReply = { readonly accept: boolean; readonly promptText?: string }

/**
 * A dialog Retest answered itself because nothing waited for it, as the page showed it: how Retest answered it, whether
 * a command was running on the page when it opened, and `popup` when a page this page opened while nothing waited for it
 * showed it. A command that was running fails with it; a dialog that opened while none was running is the parent's to
 * report.
 */
export type UnwaitedDialog = { readonly type: DialogType; readonly message: string; readonly answered: DialogAnswered; readonly during: boolean; readonly popup?: true }

/** What dialogs did while a command ran: the first one Retest answered itself, and whether a `beforeunload` kept the page. */
export type DuringCommand = { readonly unwaited: UnwaitedDialog | undefined; readonly kept: boolean }

/** A dialog that closed: its kind, and whether it was accepted. */
export type ClosedDialog = { readonly type: DialogType; readonly accepted: boolean }

/**
 * The failure of a command during which the page opened a dialog nothing waited for, which Retest answered. `command`
 * is the command as a failure names it. The dialog's text is page text: it goes in `details.dialogMessage`, as the page
 * showed it, for the parent to redact and quote, and the message leaves it out.
 *
 * @example unwaitedDialogFailure("click getByTestId('delete')", dialog, true).class // 'not_actionable'
 */
export function unwaitedDialogFailure(command: string, dialog: UnwaitedDialog, inputSent: boolean): Failure {
  const popup = dialog.popup === true ? { popup: true } : {}
  return {
    class: 'not_actionable',
    message: unwaitedDialogMessage({ type: dialog.type, answered: dialog.answered, command, popup: dialog.popup === true }),
    details: { dialog: dialog.type, dialogMessage: dialog.message, answered: dialog.answered, command, ...popup, inputSent, rule: 'R8' },
  }
}

/**
 * A command's own failure, with the dialog Retest answered while it ran named after it: the command's class, message
 * and details stay first, since its outcome is what happened, and the dialog follows in a sentence of its own and in
 * `details`. The dialog's text goes in `details.dialogMessage` for the parent to redact and quote.
 *
 * @example withUnwaitedDialog(timedOut, dialog).class // 'timeout'
 */
export function withUnwaitedDialog(failure: Failure, dialog: UnwaitedDialog): Failure {
  const popup = dialog.popup === true ? { popup: true } : {}
  return {
    ...failure,
    message: `${failure.message} ${unwaitedDialogSentence({ type: dialog.type, answered: dialog.answered, popup: dialog.popup === true })}`,
    details: { ...failure.details, dialog: dialog.type, dialogMessage: dialog.message, answered: dialog.answered, ...popup },
  }
}

/**
 * The failure of a command the page did not follow because a `beforeunload` dialog was dismissed, which keeps the page
 * where it was.
 *
 * @example keptByBeforeunload('open http://127.0.0.1:4173/next', true).class // 'not_actionable'
 */
export function keptByBeforeunload(command: string, inputSent: boolean): Failure {
  return { class: 'not_actionable', message: `Retest could not ${command}: its beforeunload dialog was dismissed, so the page stayed where it was.`, details: { dialog: 'beforeunload', inputSent } }
}

/**
 * A command's own failure of another kind, as a timeout, while a `beforeunload` dialog the test dismissed kept the page:
 * its class and message stay first, and the kept page follows.
 *
 * @example withKeptPage(timedOut).message.endsWith('so the page stayed where it was.') // true
 */
export function withKeptPage(failure: Failure): Failure {
  return { ...failure, message: `${failure.message} Its beforeunload dialog was dismissed, so the page stayed where it was.`, details: { ...failure.details, dialog: 'beforeunload' } }
}

/**
 * The failure of a command that met a dialog the test was given and has not answered, which holds the page: one sent
 * while it holds the page, which sends nothing, or the command whose input opened it and whose time ran out waiting.
 *
 * @example heldByDialog("click getByTestId('save')", 'confirm', false).class // 'not_actionable'
 */
export function heldByDialog(command: string, type: DialogType, inputSent: boolean): Failure {
  if (inputSent) {
    return {
      class: 'timeout',
      message: `Retest began to ${command}, and the ${type} dialog the test was given held the page until the time ran out. Answer it with dialog.accept() or dialog.dismiss().`,
      details: { dialog: type, inputSent: true },
    }
  }
  return {
    class: 'not_actionable',
    message: `Retest could not ${command}: the ${type} dialog the test was given still holds the page. Answer it first with dialog.accept() or dialog.dismiss().`,
    details: { dialog: type, inputSent: false },
  }
}
