import type { ConformanceDifference, SuiteDifference } from './engine-expectations.ts'

// Every case Firefox or WebKit ends otherwise than Chrome, with the outcome it gives, exactly, why in one sentence, and
// the item of the engine's page in docs/compatibility that records it; engine-expectations.ts holds each case to it.
// Chrome declares nothing. A declaration that stops holding fails its case: remove it then, with its item on that page
// and its line in the guide's section for the engine.

// A phone's layout is refused on Firefox as the page opens, and on WebKit a phone's layout takes no mouse wheel; each is
// the one error.
const firefoxMobileLayout = {
  class: 'unsupported',
  message: 'Not supported: mobileLayout\nThe Playwright driver on Firefox cannot lay a page out as a phone does, which Playwright does not support on Firefox.\nGive this Firefox target a screen with isMobile false, or run it on Chromium or WebKit.',
  details: { capability: 'mobileLayout', driver: 'playwright', drives: 'firefox', inputSent: false },
}
const webKitMobileWheel = {
  class: 'unsupported',
  message: "Not supported: scroll\nThe Playwright driver on WebKit cannot scroll getByTestId('terms') with the mouse wheel on a page laid out as a phone, which Playwright does not support on WebKit.\nScroll with keys there, give this WebKit target a screen with isMobile false, or run it on Chromium.",
  // Refused before any input, the mouse's move onto the element included (lane G1).
  details: { capability: 'scroll', driver: 'playwright', drives: 'webkit', inputSent: false },
}
const titleWithEscape = '\u009bBell tab \u001b[2J'

/** The cases of the shared browser suites an engine ends otherwise. */
export const suiteDifferences: readonly SuiteDifference[] = [
  {
    engine: 'firefox',
    suite: 'browser-actions',
    case: ['each editing key edits a field once', 'Home then X'],
    reason: "Playwright's Firefox on macOS follows the system's key bindings, where Home leaves the caret at the end of a text field.",
    documented: { item: 3, title: 'Home moves no caret in a text field on macOS.' },
    platforms: ['darwin'],
    observed: 'abcdX',
  },
  {
    engine: 'webkit',
    suite: 'browser-actions',
    case: ['each editing key edits a field once', 'Home then X'],
    reason: "Playwright's WebKit on macOS follows the system's key bindings, where Home leaves the caret at the end of a text field.",
    documented: { item: 16, title: 'On the Playwright driver on macOS, Home moves no caret in a text field.' },
    platforms: ['darwin'],
    observed: 'abcdX',
  },
  {
    engine: 'firefox',
    suite: 'browser-actions',
    case: ['a scroll delta is in CSS pixels, also on a phone page zoomed out to fit, where the wheel still scrolls'],
    reason: "Playwright's Firefox has no mobile layout, so the Playwright driver refuses a page asked to lay out as a phone as it opens.",
    documented: { item: 18, title: "On the Playwright driver, a phone's layout is refused." },
    observed: { plain: 'moved by 60', phone: { refused: firefoxMobileLayout } },
  },
  {
    engine: 'webkit',
    suite: 'browser-actions',
    case: ['a scroll delta is in CSS pixels, also on a phone page zoomed out to fit, where the wheel still scrolls'],
    reason: "Playwright's WebKit turns no mouse wheel on a page laid out as a phone, and Playwright has no touch drag there, so the Playwright driver refuses the scroll as the one error.",
    documented: { item: 18, title: 'On the Playwright driver, a page laid out as a phone takes no mouse wheel.' },
    observed: { plain: 'moved by 60', phone: { refused: webKitMobileWheel } },
  },
  {
    engine: 'firefox',
    suite: 'browser-navigation',
    case: ['an address nobody answers fails with the browser navigation error'],
    reason: 'On the Playwright driver Firefox names a refused connection by its own error, NS_ERROR_CONNECTION_REFUSED, which the driver passes on.',
    documented: { item: 7, title: "A failed navigation is told in Firefox's words." },
    observed: 'Could not open {origin}/: NS_ERROR_CONNECTION_REFUSED.',
  },
  {
    engine: 'firefox',
    suite: 'browser-navigation',
    case: ["an address nobody answers names the address without its query and the browser's error in its details"],
    reason: 'On the Playwright driver Firefox names a refused connection by its own error, NS_ERROR_CONNECTION_REFUSED, which the driver passes on.',
    documented: { item: 7, title: "A failed navigation is told in Firefox's words." },
    observed: { url: '{origin}/', errorText: 'NS_ERROR_CONNECTION_REFUSED' },
  },
  {
    engine: 'webkit',
    suite: 'browser-navigation',
    case: ['an address nobody answers fails with the browser navigation error'],
    platforms: ['darwin'],
    reason: "On the Playwright driver WebKit on macOS, measured again, tells a refused connection in the words of Retest's own WebKit driver.",
    documented: { item: 1, title: "A failed navigation is told in WebKit's words." },
    observed: 'Could not open {origin}/: Could not connect to the server.',
  },
  {
    engine: 'webkit',
    suite: 'browser-navigation',
    case: ["an address nobody answers names the address without its query and the browser's error in its details"],
    platforms: ['darwin'],
    reason: "On the Playwright driver WebKit on macOS, measured again, tells a refused connection in the words of Retest's own WebKit driver.",
    documented: { item: 1, title: "A failed navigation is told in WebKit's words." },
    observed: { url: '{origin}/', errorText: 'Could not connect to the server.' },
  },
  {
    engine: 'webkit',
    suite: 'browser-navigation',
    case: ['an address nobody answers fails with the browser navigation error'],
    platforms: ['win32'],
    reason: 'On the Playwright driver WebKit on Windows tells a refused connection in its own words, which the driver passes on.',
    documented: { item: 1, title: "A failed navigation is told in WebKit's words." },
    observed: 'Could not open {origin}/: Could not connect to server.',
  },
  {
    engine: 'webkit',
    suite: 'browser-navigation',
    case: ["an address nobody answers names the address without its query and the browser's error in its details"],
    platforms: ['win32'],
    reason: 'On the Playwright driver WebKit on Windows tells a refused connection in its own words, which the driver passes on.',
    documented: { item: 1, title: "A failed navigation is told in WebKit's words." },
    observed: { url: '{origin}/', errorText: 'Could not connect to server' },
  },
  {
    engine: 'webkit',
    suite: 'browser-navigation',
    case: ['an address nobody answers fails with the browser navigation error'],
    platforms: ['linux'],
    reason: 'On the Playwright driver WebKit on Linux tells a refused connection in its own words, which the driver passes on.',
    documented: { item: 1, title: "A failed navigation is told in WebKit's words." },
    observed: 'Could not open {origin}/: Could not connect to 127.0.0.1: Connection refused.',
  },
  {
    engine: 'webkit',
    suite: 'browser-navigation',
    case: ["an address nobody answers names the address without its query and the browser's error in its details"],
    platforms: ['linux'],
    reason: 'On the Playwright driver WebKit on Linux tells a refused connection in its own words, which the driver passes on.',
    documented: { item: 1, title: "A failed navigation is told in WebKit's words." },
    observed: { url: '{origin}/', errorText: 'Could not connect to 127.0.0.1: Connection refused' },
  },
  {
    engine: 'webkit',
    suite: 'browser-state',
    case: ['capture saves the session cookies and the localStorage the sign-in wrote'],
    platforms: ['win32'],
    reason: "Playwright's WebKit build for Windows keeps cookies in a jar of its own that has no SameSite rule, so each saved cookie reads as None.",
    documented: { item: 16, title: "On Windows a cookie's SameSite rule reads as None." },
    observed: {
      session: { name: 'task-app-session', value: '<token>', domain: '127.0.0.1', path: '/', expires: -1, httpOnly: true, secure: false, sameSite: 'None' },
      rememberSameSite: 'None',
    },
  },
  {
    engine: 'firefox',
    suite: 'browser-navigation',
    case: ['a title reaches the parent as the page has it, a C1 control character and all', 'the goto hands over the title'],
    reason: "Playwright's Firefox, measured again, also keeps an ESC character in document.title where Chrome's reads it as a space.",
    documented: { item: 8, title: 'A title keeps the control characters `document.title` keeps.' },
    observed: { ok: true, kind: 'goto', url: '{origin}/titles/echo', page: { url: '{origin}/titles/echo', title: titleWithEscape } },
  },
  {
    engine: 'firefox',
    suite: 'browser-navigation',
    case: ['a title reaches the parent as the page has it, a C1 control character and all', 'the navigation hands over the title'],
    reason: "Playwright's Firefox, measured again, also keeps an ESC character in document.title where Chrome's reads it as a space.",
    documented: { item: 8, title: 'A title keeps the control characters `document.title` keeps.' },
    observed: [titleWithEscape],
  },
  {
    engine: 'webkit',
    suite: 'browser-navigation',
    case: ['a title reaches the parent as the page has it, a C1 control character and all', 'the goto hands over the title'],
    reason: "Playwright's WebKit, measured again, also keeps an ESC character in document.title where Chrome's reads it as a space.",
    documented: { item: 2, title: 'A title keeps the control characters `document.title` keeps.' },
    observed: { ok: true, kind: 'goto', url: '{origin}/titles/echo', page: { url: '{origin}/titles/echo', title: titleWithEscape } },
  },
  {
    engine: 'webkit',
    suite: 'browser-navigation',
    case: ['a title reaches the parent as the page has it, a C1 control character and all', 'the navigation hands over the title'],
    reason: "Playwright's WebKit, measured again, also keeps an ESC character in document.title where Chrome's reads it as a space.",
    documented: { item: 2, title: 'A title keeps the control characters `document.title` keeps.' },
    observed: [titleWithEscape],
  },
  {
    engine: 'webkit',
    suite: 'browser-navigation',
    case: ['goBack onto a response with no content fails at once, naming the navigation the browser gave up, and the history stays at the page that stayed'],
    reason: "Playwright's WebKit, measured again, also keeps its history at the entry it gave up, so the next move back goes to that entry, whose address now answers with no content again.",
    documented: { item: 3, title: "WebKit's history stays at an entry it gave up." },
    observed: {
      next: { ok: true, kind: 'goto', url: '{origin}/flip', page: { url: '{origin}/flip', title: 'Page' } },
      backAgain: {
        ok: false,
        failure: {
          class: 'not_actionable',
          message:
            'Could not go back to {origin}/flip: the browser sent the request and gave the navigation up without opening a document, as it does for a response with no content or a download. The page stayed on {origin}/flip.',
          details: { url: '{origin}/flip', inputSent: true },
        },
      },
      shown: '/flip?for=forward',
    },
  },
  {
    engine: 'firefox',
    suite: 'browser-secrets',
    case: ['a fill bound to its origin still lets the page move within the document, and leave once the text has arrived', 'the page leaves after receiving the text once', 'the text reached one request'],
    reason: "Playwright's Firefox, measured again, also cancels the request a page sends just before it leaves for another document.",
    documented: { item: 9, title: 'A request the page starts as it leaves is cancelled.' },
    observed: 0,
  },
  {
    engine: 'webkit',
    suite: 'browser-secrets',
    case: ['a fill bound to its origin still lets the page move within the document, and leave once the text has arrived', 'the page leaves after receiving the text once', 'the text reached one request'],
    reason: "Playwright's WebKit cancels the request a page sends just before it leaves in some runs and sends it in others, by the engine's own timing, so the text reaches no request or one, never two.",
    documented: { item: 17, title: 'On the Playwright driver, a request the page starts as it leaves may be cancelled.' },
    observed: 'no request or one',
  },
  {
    engine: 'firefox',
    suite: 'browser-context',
    case: ['a place and the permission to read it reach the page (C-082)'],
    reason: "Playwright's Firefox gives the page the place without asking, and its Permissions API still answers prompt for it.",
    documented: { item: 17, title: 'A granted place still reads as `prompt`.' },
    observed: { place: '52.52,13.4', permission: 'prompt' },
  },
  {
    engine: 'firefox',
    suite: 'browser-context',
    case: ["one of Playwright's phones by name lays the page out at its screen (C-076)"],
    reason: "Playwright does not lay a page out as a phone's on Firefox, so the driver refuses a phone by name rather than open a page that only looks like one.",
    documented: { item: 5, title: 'No phone or touch screen.' },
    observed: { refused: firefoxMobileLayout.message },
  },
]

/** The conformance cases an engine ends otherwise. */
export const conformanceDifferences: readonly ConformanceDifference[] = []
