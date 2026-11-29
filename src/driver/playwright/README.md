# The Playwright driver

Playwright, the `playwright` library, as a fourth web driver beside Retest's own Chromium, Firefox and WebKit drivers. It
answers today's contract, `WebRuntime` and `WebSession` in `src/browser/contract.ts`, so the runner does not know which
driver it talks to. Nothing of the old drivers changes.

One switch chooses the driver. `RETEST_DRIVER=playwright` runs every web target on this driver; unset or empty, every
target runs on Retest's own drivers as before. Any other value is refused by name. The switch is read in
`src/driver/choice.ts`, by the runner for a run on Retest's own launchers (`runFiles` without a `launch`), by the agent
host for an engine it has no launcher for, and by `tests/integration/engines.ts` for the integration tests. A launcher a
caller hands in stays the caller's choice.

## Who owns which file

Eight lanes fill the driver at once. Each lane changes its own file and nothing else of this folder.

| File | Lane | What it answers |
| --- | --- | --- |
| `finders.ts`, `finders-*.ts` | B1 looks and finders | How a recipe's step becomes a Playwright finder (`stepFinder`), frames (`frameScope`, `enterFrames`), shadow roots, whole-text matching (R9), the looks: `observe`, `observePage`, `readLook`, the look engine (`finders-engine.ts`), the change count a look waits on (`waitAfter`), and element identity (`readElements`, `dispatchPinned`). |
| `actions.ts` | B2 actions | `click`, `fill` of plain text, and every other action: `tap`, `hover`, `press`, `select`, `check`, `uncheck`, `scroll`, `setInputFiles`, `dragTo`. The look for one match before an action (`awaitOneMatch`). |
| `page-events.ts` | B3 what the page opens | `armDialog`, `answerDialog`, `onUnwaitedDialog`, `armPopup`, `files` (file pickers and downloads), `setChooserFiles`, `close`, and the context's download setting (`eventContextOptions`). |
| `network.ts` | B4 network and records | `addRoute`, `removeRoute`, `onRouteRefused`, `collectDiagnostics`, the proxy (`networkContextOptions`, `throughProxy`), and the page session's `madeUpDocument`, which lane B6 reads. Beside it: `network-routes.ts` (routes, and which documents a route served) and `network-records.ts` (the console and network records). |
| `capture.ts` | B5 pictures and layout | `screenshot`, `takePicture`, `observeLayout`. Live frames (`frameSource`) are added to the page class once they are built. |
| `secrets.ts` | B6 secrets | A `fill` that carries a secret or is bound to origins (`isSecretFill`, `fillSecret`). |
| `guard.ts`, `guard-source.ts` | B6 secrets | The guard on input (R7) every lane that sends input calls: `guardedInput`, and the page source it runs. `guard-plain-fill.ts` holds the foundation's plain fill, guarded, until B2 routes its own fill through `guardedInput`. |
| `runtime.ts` and `runtime-*.ts` | B7 browsers and state | The launch and the close (`startBrowser`, `PlaywrightBrowser`), contexts and their refusals (`runtimeRefusal`), navigation and its reports (`NavigationTracker`, `goto`, `history`), the page's loss (`PageLoss`), disposal (`disposePage`). `runtime-context.ts`: emulation, saved state and its capture (`contextOptionsFor`, `contextRefusal`, `captureState`). `runtime-page-text.ts`: the page's text for host checks (`readPage`). `runtime-output.ts`: the browser's own output in its log. |
| `electron.ts` | B8 Electron | What an Electron target gets on this driver (`electronRefusal`). The browser pool asks this file. |

The foundation, and only the foundation, changes these files. A lane that needs one of them changed says so to the
orchestrator.

| File | What it holds |
| --- | --- |
| `page.ts` | The thin page class. It routes every command and every member of the contract to the lane that owns it, and keeps what every command shares. |
| `index.ts` | What the runner, the agent host and the tests import: `launchPlaywright`, `playwrightExecutable`, `PlaywrightBrowser`, `electronRefusal`. |
| `library.ts` | The one door to the `playwright` library: its types, and `loadPlaywright`. |
| `dom-names.ts` | Four empty DOM types Playwright's declarations name, since Retest compiles without the DOM library. |
| `session.ts` | `PageSession`, what every lane is handed for one page, and `NavigationState`, how the main frame stands. |
| `call.ts` | `Call`: one command's deadline, signal, token and how far its input got. |
| `errors.ts` | How a Playwright error becomes a Retest failure. |
| `locators.ts` | The entry point from a locator recipe to Playwright locators (`locate`). |
| `input-state.ts` | How far input got when Playwright failed after the hand-over (R4), where probe A2's rule goes. |
| `not-built.ts` | The failure for a member no lane has built yet. |

## What the foundation built

Working, end to end: launch and close; a page in a browser context of its own with a base address; `goto`, `reload`,
`goBack` and `goForward`; every navigation of the main frame told with its cause, its document and its title; `observe`
for any locator outside a frame; `observePage`; `click`; `fill` of plain text; the screenshot; the page's text for host
checks; the loss of a page or a browser.

Everything else answers `unsupported`, with a sentence that names the member and says it is not built yet on the
Playwright driver (`notBuilt`). A member the contract lets a driver leave out, and whose absence the runner reports by
name, is left off the page class until its lane builds it: `frameSource` and `capture`. Element identity, `readElements` and
`dispatchTo`, is built (lane B1).

## Conventions

### An action

1. The lane builds the locator through `locate` (`locators.ts`).
2. `awaitOneMatch` (`actions.ts`) looks until the locator matches exactly one element. Several matches fail at once as
   `ambiguous`, none by the deadline as `not_found`. Nothing is sent while it looks.
3. `call.handOver` (`call.ts`) hands the action to Playwright with `call.limits`: the time left as `timeout` and the
   command's `signal`. Playwright's own wait for the element runs inside that time (V5).
4. From the hand-over the input counts as `unknown` (R4). A failure after it stays `unknown` unless
   `inputAfterFailure` (`input-state.ts`) can prove nothing went; today it never can.
5. Navigations the action starts are told as the action's because its input runs inside
   `session.navigation.delivering`.

Never pass `force`, never call `dispatchEvent`, and never use `evaluate` to click or set a value (R7).

### Time limits

Every Playwright call that takes a `timeout` gets `call.limits`, or `call.deadline.commandTimeoutMs`, which is at least one
millisecond: Playwright reads zero as no limit at all. A call that takes no time limit of its own, such as
`evaluateAll`, `count` or `title`, goes through `call.within(...)`, which bounds it by the time left and the signal. A
command that fails as out of time waits out its budget first (`call.outlast`), so it never answers early.

### A Playwright error

A lane lets the error throw, or passes it to `failureFromPlaywright` (`errors.ts`) with the command's description and
whether input went. In this order: the command was stopped (`commandStopped`), the page is gone (`connectionEnded`),
the time ran out (`timedOut`), or the browser said why. Playwright's message never goes into a failure whole: its call
log names whole addresses, queries included. Only `playwrightErrorText`, its first line with every address cut to origin
and path, may be quoted. Playwright tells only a timeout apart by class; `errors.ts` reads its other errors by their
name and the words of release 1.65.1, and the unit tests in `tests/unit/driver-playwright-errors.test.ts` hold those words.

### A locator recipe

`locate(page, recipe)` checks the recipe as the parent does (`locatorProblem`), asks `frameScope` for the frame it is in,
then builds each step with `stepFinder` inside the elements the step before kept, and applies its pick: `first()`,
`last()`, or `nth(n)`, counted from the end when negative. Names and text match whole and case-sensitive unless the
recipe says `exact: false` (R9): `exact: true` is passed to Playwright. Under the `playwright` dialect, Playwright's own
default holds. A pattern is passed as a `RegExp` with its flags. A frame on the recipe's path is its element's locator,
built by the same rules, and Playwright's `contentFrame()`. Inside a pinned command (`dispatchPinned`), the locator an
action hands Playwright keeps only the pinned node.

### A look

A look reads the page through Retest's look engine (`finders-engine.ts`), a Playwright selector engine registered with
`contentScript` as Playwright loads, so it runs in Playwright's own world, out of the page's reach on all three engines
(probe A1). One look is one selector, which Playwright evaluates in one task of the page: the recipe's own finders, an
engine part that notes each match, and, joined by `or()`, an engine part that reads every match, the page's address,
title and change count, and answers as the text of an element it keeps out of the document. Retest reads that text with
`textContent()`. Never read a look through `evaluate`, `evaluateAll` or `$$eval`: they run in the page's own world.
While the main frame is opening another document, nothing is read, and a look a navigation began or ended during is
read again. A frame on the path is checked one document at a time: one match, and a frame (`enterFrames`). The page's
text for host checks is read in the same world by a finder of its own; see below.

### The guard on input (R7)

An init script puts the guard into every document and frame before the page's own scripts, and Retest reaches it only
from Playwright's own world, through a finder registered with `contentScript: true` (`guard.ts`, probe A1). Typing that
reaches a document nothing armed is stopped there, so every path that sends keys or text must call `guardedInput`, which
arms the guard for the element, runs the Playwright call, and says what the guard stopped. The guard runs before
Playwright's own check of where a press lands, which then sees nothing of a press the guard stopped and calls the click
done; `guardedInput` tries such a press again while time is left, as Playwright would. The top of `guard.ts` says how to
call it and what to do with its answer.

### What is kept shut (R1)

No trace, HAR or video is ever started. `pw:` entries are taken out of `DEBUG`, with `-pw:*` added, and `PWDEBUG` is
removed, before Playwright loads (`library.ts`). The browser starts with the old drivers' environment: this process's,
every hidden variable left out (`browserEnvironment`). Chrome's sandbox stays on. Playwright's own handlers for Ctrl-C,
SIGTERM and SIGHUP are off, so Retest's run ends its browsers.

### The browser and its process

The browser starts through Playwright's browser server on `127.0.0.1` at a path nobody can guess, and Retest connects
to it from the same process. The server is the one public way to the browser's process. Lane B7 measured on every
system and engine whether `launch()`, over a pipe, would do as well
(`tests/integration/driver-playwright-runtime-launch.test.ts`). A close, an exit without a close, and a kill of the
process that started the browser do the same by either route: each ends the browser, except that Google Chrome on
macOS outlives a killed owner by either. A browser that stops answering is ended by Playwright's own close only 30
seconds later, and only the server's `kill()` and the process it hands over end it within the close's time. The process
also carries the browser's own output, which the log keeps, redacted line by line (`runtime-output.ts`), and its id is
the record's and the tests'. On Windows the runner is put in its job before the launch, so the browser is born there.
Playwright's `logger` option is never set: on `launch()` it hears only Playwright's calls, and on `launchServer()` every
protocol message, typed text included.

### Firefox's own records (R1)

Firefox starts with preferences that keep its history, its session store and the values of its fields out of its
profile (`runtime-firefox.ts`), since Playwright's Firefox kept an address a page put a typed secret into, and lane B6's
secret gate found it there. Chromium and WebKit keep neither.

### The page's text for host checks

`readPage` asks a finder registered with `contentScript: true`, which runs in Playwright's own world on all three
engines (probe A1), whether the document has a body and whether its visible text holds each query. The page's scripts
cannot change the answer, and only the answers and the title leave the page. A read that saw the main frame commit
while it ran reads again, so every answer is of one document.

### Network and records (lane B4)

Routes are Playwright's `page.route`, with one matcher that asks Retest's own table, so Retest's pattern rules hold and
the latest route answers first. A route answers the page and every frame in it, of its own site or another (C-040); a
popup has routes of its own (C-042); a request a service worker answers, and a redirect's later hop, are never routed,
as in Playwright. A refusal's name goes to Playwright as it is. Chromium has an error of its own for each name; Firefox
fails five names as `NS_ERROR_FAILURE` and `addressunreachable` as `NS_ERROR_UNKNOWN_HOST`; WebKit fails every name as
"Blocked by Web Inspector". The page's code reads each one as a failed request.

`PageSession.madeUpDocument(frame)` says whether the document a frame shows now was served by a route. A document with no address of its own (`about:blank`, `srcdoc`) counts as made up when the document that
wrote it does. Lane B6 refuses a secret in such a document (R1).

The proxy is a context option: its server, and the bypass rules joined with commas. Playwright's loopback rule holds
(C-080): a loopback address goes through the proxy unless the bypass rules name a loopback host. A proxy's user name
and password are never passed, and a failure names the proxy by its address alone. A `goto` the proxy failed, rather
than the site, is `setup_failed` naming the proxy (`throughProxy`), in each engine's own words. Two WebKit limits are
refused by name (`networkRefusal`): on macOS WebKit puts a page's proxy in place only after its first requests have
gone, so a proxy is refused there; on Windows WebKit keeps one proxy for the whole browser, so a page whose proxy differs
from an open page's in the same browser is refused.

The records come from the page's `console`, `pageerror`, `request`, `response`, `requestfinished` and `requestfailed`
events, and on Chromium from the context's events of a service worker. A message's text is Playwright's preview of each
argument, never `jsonValue()` or `getProperties()`; an object Chromium or WebKit shortened in its preview is `(cut)`, and
Firefox writes an object as `JSHandle@object`. No header is read but the content type, no body, and no HAR. The scope
each capture names is `playwrightScope` in `network-records.ts`.

## Running it

On GitHub: `gh workflow run ci.yml --ref <branch> -f ref=<branch> -f suite=integration -f platform=linux-x64 -f driver=playwright -f files="tests/integration/browser-navigation.test.ts"`.
On Linux the image adds Playwright's Firefox and WebKit builds when the switch is set. Chromium runs at
`RETEST_TEST_BROWSER` on either driver. `tests/integration/firefox-browser-navigation.test.ts` and the other per-engine
files run a shared suite on Firefox or WebKit; with the switch they run on every system.
