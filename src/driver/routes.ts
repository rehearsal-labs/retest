import type { Failure } from '../protocol/failures.ts'

// What a driver tells the runner of a page's made-up responses: how a route's change reached the page, and a route's
// answer the driver did not serve.

/** How a route's change reached the page: the route is in place, or how many went, or why nothing changed. */
export type RouteRemoval = { readonly ok: true; readonly removed: number } | { readonly ok: false; readonly failure: Failure }

/**
 * A request a route matched whose answer the browser refused: the route's pattern as the test wrote it, the request's
 * address, and the browser's reason. Retest failed the request in its place, so it was not left held. `scope` is
 * `context` for a route of the page's browser context. `secret` names the secret whose typing refused the answer (R1,
 * D150): the answer would have brought a made-up document of the site of a field that secret was typed into, into that
 * page's group of windows, so the driver did not serve it. `serviceWorker` says a service worker answered such a
 * document after the secret was typed, in a context that has or had a route, so Retest cannot tell it from a made-up
 * one; no route answered it, and `pattern` is empty.
 */
export type RouteRefusal = { readonly pattern: string; readonly url: string; readonly reason: string; readonly scope?: 'context'; readonly secret?: string; readonly serviceWorker?: true }
