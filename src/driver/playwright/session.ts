import type { PageNavigation, ProxyOptions, WebEngine } from '../../browser/contract.ts'
import type { Deadline } from '../../protocol/deadline.ts'
import type { BrowserContext, Frame, Page } from './library.ts'
import type { MadeUpReader } from './network-documents.ts'

// What every lane of the driver is handed for one page: the Playwright page and its context, what the page was opened
// with, how its navigations stand, and whether it is gone. The thin page class in page.ts builds it once per page and
// passes it to each lane's functions; no lane keeps a page of its own.

/**
 * How the page's main frame stands, as the navigation lane (runtime.ts) follows it. Every lane reads it; only runtime.ts
 * changes how it is followed.
 */
export interface NavigationState {
  /** The main frame's origin and path as of its latest commit, or undefined before the first. */
  readonly url: string | undefined
  /**
   * How many times the main frame has committed, a new document or a move within one: a read whose count changed while
   * it ran may have read two documents.
   */
  readonly commits: number
  /** The address of the document the main frame is opening now, from its request until it commits or is given up. */
  opening(): string | undefined
  /**
   * Runs `work`, which opens an address, reloads the page or moves through its history for the command `commandToken`
   * names. The document its own request brings, and a move within the document it makes, is that command's, cause `goto`.
   */
  opened<T>(commandToken: number | undefined, work: () => Promise<T>): Promise<T>
  /**
   * The address, as origin and path, of the navigation the latest `opened` work asked for, when the browser got an
   * answer for it and gave it up without opening a document, as it does for an answer with no content or a download.
   * Undefined when that navigation opened a document, made no request, got no answer, or is still on its way.
   */
  givenUp(): string | undefined
  /** Runs `work`, which hands an action's input to the page. A navigation that begins meanwhile is that action's. */
  delivering<T>(commandToken: number | undefined, work: () => Promise<T>): Promise<T>
  /**
   * The guard heard the page begin a navigation of the main frame to `url` during the input of the command
   * `commandToken` names: its request is that command's, whenever Playwright tells of it, and until then the frame
   * counts as opening another document, for a short time at most.
   */
  begunBy(commandToken: number | undefined, url: string): void
  /** A navigation the guard heard begin will not happen, as when the test dismissed its `beforeunload` dialog. */
  stayed(): void
  /** Settles the title of every navigation already told, before a command goes past its start. */
  settleTitles(deadline: Deadline): Promise<void>
  /** Hears each navigation of the main frame as it commits. Returns a function that stops listening. */
  onNavigation(listener: (navigation: PageNavigation) => void): () => void
}

/** One page of the Playwright driver as its lanes see it. */
export type PageSession = {
  readonly engine: WebEngine
  readonly page: Page
  readonly context: BrowserContext
  /** The address relative `goto` addresses resolve against, as the page was opened with it. */
  readonly baseUrl: string | undefined
  /** Lane B4: the proxy the page's browser context goes through, as the page was opened with it, or undefined for none. */
  readonly proxy?: ProxyOptions | undefined
  /** Lane D7: the channel the browser was started from, such as `msedge`, when one was named. */
  readonly channel?: string | undefined
  readonly navigation: NavigationState
  /** Why the page is gone, once it is: it crashed, it closed, or its browser went. Undefined while it is there. */
  lost(): string | undefined
  /** Where an error thrown by a listener of the page's goes, so it never reaches the page's own events. */
  readonly onListenerError: (error: unknown) => void
  /**
   * The first document that can read a field in the frame `field` and that a made-up response served, or that Retest
   * cannot tell from one: a secret is never typed where one can read it (R1, D117, secrets.ts). With no frame for the
   * field, every document of the page and its openers counts. Lane B4 supplies it with its routes; absent, none is.
   */
  readonly madeUpReader?: (field: Frame | undefined) => Promise<MadeUpReader | undefined>
}
