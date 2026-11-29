import type { NewPageOptions, RequestResult } from '../../browser/contract.ts'
import type { RouteRefusal, RouteRemoval } from '../../browser/routes.ts'
import type { DiagnosticCollection } from '../../diagnostics/observations.ts'
import type { Failure } from '../../protocol/failures.ts'
import { notBuilt, notBuiltError } from './not-built.ts'

// Lane B4, the network: made-up responses (routes), the proxy, and the console and network records. Not built yet. A
// route is refused by name, a page whose target names a proxy does not open, and diagnostics answer that they cannot
// start, which the run records as capture unavailable with this lane's sentence.

/** Why a page cannot open with these options on this lane, or undefined when it can: a proxy is not built yet. */
export function networkRefusal(options: NewPageOptions): Failure | undefined {
  return options.proxy === undefined ? undefined : notBuilt('A proxy')
}

/** `page.route()`: not built yet. */
export function addRoute(): Promise<RequestResult> {
  return Promise.resolve({ ok: false, failure: notBuilt('page.route()') })
}

/** `page.unroute()`: not built yet. */
export function removeRoute(): Promise<RouteRemoval> {
  return Promise.resolve({ ok: false, failure: notBuilt('page.unroute()') })
}

/** No route is ever added, so none is ever refused: the listener is kept for nothing to call. */
export function onRouteRefused(_listener: (refusal: RouteRefusal) => void): () => void {
  return () => undefined
}

/** Console and network records: not built yet, so their capture never starts. */
export function collectDiagnostics(): Promise<DiagnosticCollection> {
  return Promise.reject(notBuiltError('Console and network records'))
}
