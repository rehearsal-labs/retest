import type { PageNavigation, WebSession } from './contract.ts'
import type { Failure } from '../protocol/failures.ts'

// A page a test's page opens, by `window.open`, a link with a target or a form that posts to a new window, as the driver
// hands it to the runner.

/**
 * How a popup's page ended: `closed` when its target ended while the browser stayed, as a page that closes itself does,
 * and `lost` with the reason when the connection to the browser ended, which takes every page with it.
 */
export type PopupEnd = { readonly kind: 'closed' } | { readonly kind: 'lost'; readonly reason: string }

/**
 * A page a page opened, set up before its first document and running: its page; `follow`, which hears its navigations,
 * from its first on, those told before the call included, in order; `first`, which settles with its first navigation
 * once it commits within `timeoutMs`, or undefined when none came; `gone`, which settles with how the page ended; and
 * `closed`, which says at once whether its target ended while the browser stayed.
 */
export type OpenedPopup = {
  readonly page: WebSession
  readonly follow: (listener: (navigation: PageNavigation) => void) => () => void
  readonly first: (timeoutMs: number) => Promise<PageNavigation | undefined>
  readonly gone: Promise<PopupEnd>
  readonly closed: () => boolean
}

/** A wait for the next page a page opens: that page, or why none came. */
export type PopupWait = { readonly ok: true; readonly popup: OpenedPopup } | { readonly ok: false; readonly failure: Failure }

/** A page armed for the next page it opens, with the wait for it; or why it cannot be armed. */
export type PopupArming = { readonly ok: true; readonly opened: Promise<PopupWait> } | { readonly ok: false; readonly failure: Failure }

/**
 * How long a wait for a popup lasts, `timeoutMs`, and how long setting the popup's page up may take once it opened,
 * `setupMs`, as a new page's setup does. `signal` stops the wait, with its reason when that is a `Failure`.
 */
export type PopupWaitOptions = { readonly timeoutMs: number; readonly setupMs: number; readonly signal?: AbortSignal | undefined }

/**
 * A popup's first navigation, which the page tells when it commits, within `timeoutMs`. Undefined when none came in time,
 * or the popup went first.
 */
export async function firstNavigation(follow: OpenedPopup['follow'], gone: Promise<PopupEnd>, timeoutMs: number): Promise<PageNavigation | undefined> {
  const { promise, resolve } = Promise.withResolvers<PageNavigation | undefined>()
  const stop = follow(resolve)
  const timer = setTimeout(() => resolve(undefined), timeoutMs)
  void gone.then(() => resolve(undefined))
  try {
    return await promise
  } finally {
    stop()
    clearTimeout(timer)
  }
}
