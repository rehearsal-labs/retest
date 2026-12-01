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
| `actions.ts` | B2 actions | `click`, `tap`, `hover`, `fill` of plain text, `check` and `uncheck`, the check at the hand-over that the runner's element is still the one (`stillOneMatch`), and the hand-over every action shares (`deliver`). Beside it: `actions-keys.ts` (`press`, `select`), `actions-scroll.ts`, `actions-drag.ts`, `actions-files.ts` (`setInputFiles`), `actions-failures.ts` (the failures' words), and `actions-world.ts` (reads apart from the page's scripts). |
| `page-events.ts` | B3 what the page opens | `armDialog`, `answerDialog`, `onUnwaitedDialog`, `armPopup`, `files` (file pickers and downloads), `setChooserFiles`, `close`, and the context's download setting (`eventContextOptions`). |
| `network.ts` | B4 network and records, D4 routes of a context | `addRoute`, `removeRoute`, `addRouteIn`, `removeRoutesIn`, `onRouteRefused`, `collectDiagnostics`, the proxy (`networkContextOptions`, `throughProxy`), and the page session's `madeUpReader`, which lane B6 reads. Beside it: `network-routes.ts` (the routes of a page or a context), `network-documents.ts` (which documents of a context a route served, and which can read a field), `network-patterns.ts` (Playwright's own pattern rules) and `network-records.ts` (the console and network records). |
| `capture.ts` | B5 pictures and layout | `screenshot`, `takePicture`, `observeLayout`. Live frames (`frameSource`) are added to the page class once they are built. |
| `pictures-frames.ts`, `chrome-capture.ts` | G5 pictures | Where an element inside frames is, in the top page's coordinates, from Playwright's own reads (`placedElement`, C-037); and the session to Chrome every Chromium page holds from the start, through which a page opening another document is pictured (`holdChromeSession`, C-062). |
| `pictures-fields.ts`, `pictures-mask.ts` | D7 pictures | The read of the field a secret goes into, just before the first key and again every 40 ms from the last (`foundField`, `readFields`), for the pixel policy (C-063, C-064); and the masks of a compared picture, read in Playwright's utility world and painted in Retest's own process (`maskBoxes`, `paintMasks`, C-061). How a compared picture is taken (`comparedAs`, C-060) and the scroll of an element into view (C-059) are in `capture.ts`. |
| `secrets.ts` | B6 secrets | A `fill` that carries a secret or is bound to origins (`isSecretFill`, `fillSecret`). |
| `guard.ts`, `guard-source.ts` | B6 secrets | The guard on input (R7) every lane that sends input calls: `guardedInput`, and the page source it runs. |
| `runtime.ts` and `runtime-*.ts` | B7 browsers and state | The launch and the close (`startBrowser`, `PlaywrightBrowser`), contexts and their refusals (`runtimeRefusal`), navigation and its reports (`NavigationTracker`, `goto`, `history`), the page's loss (`PageLoss`), disposal (`disposePage`). `runtime-context.ts`: emulation, saved state and its capture (`contextOptionsFor`, `contextRefusal`, `captureState`). `runtime-page-text.ts`: the page's text for host checks (`readPage`). `runtime-output.ts`: the browser's own output in its log. `runtime-folders.ts`: the folder each launch's profile and artifacts go in, and the sweep of a killed run's. |
| `browsers-context.ts`, `browsers-state.ts` | D5 browsers and targets | A page's browser context settings by Playwright's names (`browsersContextOptions`) and a context the browser would not open for one of them (`browsersOpenFailure`), Playwright's devices by name (`playwrightDevice`, `nearDevices`), a new viewport size on an open page (`setViewportSize`), and IndexedDB in a saved state (`storedDatabases`, `playwrightDatabases`). The channel of a Chrome or Edge target is passed to the launch in `runtime.ts`. |
| `finders-states.ts` | D2 checks | What a check reads of the one match, written into the look engine as Playwright 1.65.1's own rules: the value through a label (C-046), enabled and disabled by Playwright's role table (C-047), and the facts a check asks for (`LookFacts`): editable, empty, focused, the part in the viewport, an attribute, a CSS property and the id (C-049). |
| `actions-focus.ts`, `finders-reads.ts`, `finders-reads-source.ts`, `runtime-load-states.ts` | D6 navigation and page reads | `focus`, `blur` and `scrollIntoView` (`focusCommand`), which the page runs through `executeAdded`; the facts a read of the test's asks of a look (`readFactsSource`, run by the look engine), the note of a field a secret was typed into (`markSecretField`) and an element's box (`withBox`); and the wait for a load state (`waitForLoadState`). |
| `electron.ts`, `electron-*.ts` | B8 Electron | An Electron app on Playwright's Electron support (`launchElectron`), which the browser pool starts an Electron target with: the launch and what Retest adds to it (`electron-launch.ts`), each window as a page of this driver (`electron-page.ts`), and the windows record and the main process's windows (`electron-windows.ts`). |

The foundation, and only the foundation, changes these files. A lane that needs one of them changed says so to the
orchestrator.

| File | What it holds |
| --- | --- |
| `page.ts` | The thin page class. It routes every command and every member of the contract to the lane that owns it, and keeps what every command shares. |
| `index.ts` | What the runner, the agent host and the tests import: `launchPlaywright`, `playwrightExecutable`, `PlaywrightBrowser`, `launchElectron`. |
| `library.ts` | The one door to the `playwright` library: its types, and `loadPlaywright`. |
| `dom-names.ts` | Four empty DOM types Playwright's declarations name, since Retest compiles without the DOM library. |
| `session.ts` | `PageSession`, what every lane is handed for one page, and `NavigationState`, how the main frame stands. |
| `call.ts` | `Call`: one command's deadline, signal, token and how far its input got. |
| `errors.ts` | How a Playwright error becomes a Retest failure. |
| `locators.ts` | The entry point from a locator recipe to Playwright locators (`locate`). |
| `input-state.ts` | How far input got when Playwright failed after the hand-over (R4): probe A2's rule, read from Playwright's call log. Lane B2 owns it since probe A2 reported. |
| `capabilities.ts` | What the driver declares, per engine and for Electron (lane C1). The runner reads it before it calls. |

## What the foundation built

Working, end to end: launch and close; a page in a browser context of its own with a base address; `goto`, `reload`,
`goBack` and `goForward`; every navigation of the main frame told with its cause, its document and its title; `observe`
for any locator outside a frame; `observePage`; `click`; `fill` of plain text; the screenshot; the page's text for host
checks; the loss of a page or a browser.

The lanes have since built every member; `notBuilt` is gone. A member the contract lets a driver leave out, and whose
absence the runner reports by name, is left off the page class: `capture`. Element identity, `readElements` and
`dispatchTo`, is built (lane B1).

## What the driver declares (lane C1)

The driver exports what it can do, as `src/driver/capabilities.ts` names capabilities, in `capabilities.ts`: one
declaration per engine and system, and one for Electron. Every page and browser of the driver gives its declaration as
`capabilities`, and the runner reads it before it calls: a command or a request whose capability is not declared never
reaches the driver and fails with the one error, `notSupported`, "Not supported: <capability>", who cannot, and what to
do instead. Firefox declares no phone layout, since Playwright takes `isMobile` there and does nothing with it; WebKit
on macOS declares no proxy (decision D85); only Chromium declares a tap, since Playwright's Firefox and WebKit report
`navigator.maxTouchPoints` 0 on a page with a touch screen and the driver taps only where a page reports touch points;
Electron declares no emulated screen, touch screen, tap, proxy or popup blocker. Where the driver declares a capability and cannot do it for one element or one case, such as a date field it
would set by script, a made-up redirect on WebKit, or a second proxy in one WebKit browser on Windows, it answers with
the same error, naming the capability. Its answers to an action are read as the closed list of `src/driver/answers.ts`.

## Conventions

### An action

Before the driver is asked, the runner looks once and again through this driver's `observe` until each element the
action names matches exactly one, holds a key to an element a person could reach, and words every refusal
(`src/runner/before-action.ts`, lane C2). The page says so with `runnerLooks`. The look at the action's own element is
`lookToAct`, the same look keyed (`observeKeyed`), and the runner sends the action through `dispatchTo`, pinned to the
element that look judged (`finders-identity.ts`, review finding 7). What follows is the driver's own part.

1. The lane builds the locator through `locate` (`locators.ts`). Inside a pinned command it keeps only the pinned
   element, so Playwright's own wait, its hit test and its input reach that element or none.
2. `stillOneMatch` (`actions.ts`; `bothStill` for a drag) looks once, waiting for nothing, whether the locator still
   matches exactly one element, and that it is the pinned one. If not, the page changed after the runner's look, and the
   driver answers `stale` (`not_actionable`, `details.stale`, the count it saw, nothing sent), or `refused: 'moved'` for
   another element in its place. The runner then looks again within the action's time and words what it finds. Such an
   answer given after Retest focused the element for a key or a fill carries `focusSent` and is final, so the page never
   hears a second focus for one action. A key is judged visible and enabled again in the task that focuses its element. The driver never words `not_found` or `ambiguous` for the element; only a select's
   option keeps them (`details.choice`). On a touch screen the runner sends a click as a `tap`, and a check or an uncheck
   with `tap: true`; the driver taps or clicks as told.
3. `call.handOver` (`call.ts`) hands the action to Playwright with `call.limits`: the time left as `timeout` and the
   command's `signal`. Playwright's own wait for the element runs inside that time (V5).
4. From the hand-over the input counts as `unknown` (R4). A failure after it stays `unknown` unless
   `inputAfterFailure` (`input-state.ts`) proves nothing went: probe A2's rule reads "not sent" from the action's call
   log, when the log lacks the line of the action's input and every line in it is one Playwright logs before any
   input. A line the rule does not know reads `unknown`. `driver-playwright-actions-input-signs` pins each sign on the
   real library. A call to Playwright's keyboard or mouse keeps no call log, so it stays `unknown` once handed over.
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

Phase D's forms (lane D1, `stepIn` in `finders.ts`): XPath goes to `locator()` after `xpath=`; `getByRole`'s
description and states go as they are; a pick step, `filter()`, `and()` and `or()` work on what the step before kept.
Where Playwright has no `exact` or compares an attribute as written, Retest's whole-text rule goes as a pattern
(`spacedPattern`): a filter's `hasText` and `hasNotText`, alt text and a title, as for a placeholder. A filter's
`visible` is not Playwright's own: it is a part of the look engine (`visiblePart`) chained after the filter, which keeps
an element by the same visibility a look reads for `toBeVisible`, in Playwright's own world. The locators a
step holds (`has`, `hasNot`, `and`, `or`) are built from the page, never through the frames on the recipe's path, since
Playwright reads them from each match or from the document the recipe finds in. The driver declares the capability
`locatorForms` (`capabilities.ts`); the runner refuses each of these forms on a page that does not, with the one error,
naming the member (`locatorFormUndeclared`).

### A look

A look reads the page through Retest's look engine (`finders-engine.ts`), a Playwright selector engine registered with
`contentScript` as Playwright loads, so it runs in Playwright's own world, out of the page's reach on all three engines
(probe A1). One look is one selector, which Playwright evaluates in one task of the page: the recipe's own finders, an
engine part that notes each match, and, joined by `or()`, an engine part that reads every match, the page's address,
title and change count, and answers as the text of an element it keeps out of the document. Retest reads that text with
`textContent()`. Never read a look through `evaluate`, `evaluateAll` or `$$eval`: they run in the page's own world.
While the main frame is opening another document, nothing is read, and a look a navigation began or ended during is
read again; once the time is up such a look is never returned, and fails as a look the opening document held. A
navigation the guard on input hears the page begin while an action's input arrives (the document's own `navigate`
event, before Playwright tells of its request) counts as on its way from that moment: the main frame's is the action's,
and a frame's holds every look into that document, until Playwright tells of its request or the frame commits, for two
seconds at most. A frame on the path is checked one document at a time: one match, and a frame (`enterFrames`). A layout
look waits for the page's next change as every look does (`waitAfter`), and answers with the change count, read just
before its measure. The layout measure and its answer are plain elements, so no name of Retest's can be one the page
defined. The page's text for host checks is read in the same world by a finder of its own; see below.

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
also carries the browser's own output, which the log keeps, redacted line by line, with every address in a line kept
as the console and network records keep it: origin and path, no credentials, query or fragment (`runtime-output.ts`).
Firefox prints each uncaught error of a page there with the script's whole address. Its id is the record's and the
tests'. On Windows the runner is put in its job before the launch, so the browser is born there.
Playwright's `logger` option is never set: on `launch()` it hears only Playwright's calls, and on `launchServer()` every
protocol message, typed text included.

Playwright makes the browser's profile and its artifacts folder, where downloads land first, in the system's temporary
folder, read through `os.tmpdir()` as it launches, and only its own close removes them. Retest gives each launch a folder
of its own, `retest-browser-<pid>-…` with a file that names this process, and points the `os` module's `tmpdir` there
while Playwright makes them (`runtime-folders.ts`, decisions D118 and D136). Playwright refuses a profile folder among a
launch's arguments, so this is the one route it leaves, and it rests on how Playwright 1.65.1 launches: a launch whose
folder stays empty writes a line saying so in the browser's log. The close removes them
once the browser has ended. A run killed outright leaves them, and the next launch on the machine, whatever it is for,
removes every such folder whose process is gone; never one whose process lives, one another user owns, a link, or one
without the file.

What a run killed outright can still leave in the temporary folder, which no launch removes:

- Chrome's own `com.google.Chrome.*` file, which Chrome makes there itself and removes as it closes.
- The profile and artifacts folders of a launch Playwright tried again on Linux after glibc's "Inconsistency detected
  by ld.so": the second try makes them after Retest has pointed `tmpdir` back, in the system's temporary folder. Covering
  it would hold every other launch of the process until each browser has started.
- The socket of a browser shared for raw access (lane D9): an empty socket file, named after its browser, in
  Playwright's folder for sockets, `pw-<hash of the user>/browser` in the temporary folder, or under XDG_RUNTIME_DIR
  when that is set. Only this user can open that folder, nothing listens on the socket once its browser is gone, and
  Playwright names each socket after its own browser, so a later share never meets it.

### Firefox's own records (R1)

Firefox starts with preferences that keep its history, its session store and the values of its fields out of its
profile (`runtime-firefox.ts`), since Playwright's Firefox kept an address a page put a typed secret into, and lane B6's
secret gate found it there. Chromium and WebKit keep neither.

### The page's text for host checks

`readPage` asks a finder registered with `contentScript: true`, which runs in Playwright's own world on all three
engines (probe A1), whether the document has a body, whether its visible text holds each query, and its title, all in
one query, so every answer of a reading comes from one moment of the page. The page's scripts cannot change the answer,
and only the answers and the title leave the page. A read that saw the main frame commit
while it ran reads again, so every answer is of one document.

## Actions

The actions lane's own rules, beside the conventions above:

- Retest reads what an action needs of the page through a selector engine Playwright runs in its own utility world
  (`actions-world.ts`), registered when the library loads, before any page opens: Playwright gives a document only the
  engines registered when it first queries it. Nothing of it runs in the page's own world.
- Every click, tap, hover, fill, key and drag goes through lane B6's `guardedInput` (`guard.ts`), which also tries a
  press another element took again. A drag's press must start on its source, and its release, or its HTML drop, must
  land on its target. A wheel, a mouse moved to a point of the page and files go as they are: the guard takes none of
  them. A select's choice reaches Retest from the guard at the select's own change, even when that change sends the
  page on.
- How far input got is read from Playwright's call log of the action (`input-state.ts`), pinned by
  `tests/integration/driver-playwright-actions-input-signs.test.ts`. A key or a wheel sent through Playwright's keyboard
  or mouse keeps no call log, so it counts as unknown once handed over.
- The running action is stopped when the page crashes or closes, its context closes or its browser goes: on WebKit
  Playwright otherwise waits out its whole time, or reports a hover or a tap as done (decision D47).
- Never `locator.check()`, which clicks again when the page replaces the box, and never `trial: true` as a look, which
  sends the real input (decision D47).
- Firefox drops input that arrives while a page holds a synchronous request open, and Playwright reports the click as
  done (decision D49). No rule of Retest's notices it; an app that does this loses the click on Firefox.
- A drag is Retest's own steps with Playwright's mouse, not Playwright's `dragTo` (decision D110): Playwright's `hover`
  over the source, with its own wait, then the press, the moves to the target's centre, one fresh read of the target, a
  last move onto its centre when the page moved it, and the release (`actions-drag.ts`). Playwright's `dragTo` reads the
  target once, before its moves, and releases where it stood, so a sortable list that moves the slot aside as the drag
  begins would get no drop. One fresh read and no loop: a target that moves again after it gets the release where it
  stood, and the guard stops that release. An HTML drag goes through Playwright's own handling of the mouse, as it does
  in `dragTo`.
- On Chromium, Playwright hears that the page began an HTML drag through a `dragstart` listener of its own, and throws
  the drag away when it hears none. A page whose own listener stops every `dragstart` first therefore gets no drop, and
  the drag fails by name: the guard heard the drag begin, and no drag event reached the target (decision D111). Retest
  0.5.2 carried such a drag to its drop.

### Network and records (lane B4)

Routes are Playwright's `page.route` and `context.route`, each with one matcher that asks Retest's own table
(`RouteTable`), so the latest route answers first and the records can name it. Which route matches is decided by
Playwright's own rules, ported from release 1.65.1 (`network-patterns.ts`, C-041) and held to Playwright's `urlMatches`
by `tests/unit/driver-playwright-patterns.test.ts`: a glob of Playwright's syntax, read against the page's base address
when it starts with neither `*` nor a scheme, a regular expression, and a URL pattern by its parts. A page's route
answers the page and every frame in it, of its own site or another (C-040), and no popup, which has routes of its own;
a route of the context (lane D4, C-042) answers every page of the context, a popup's first document included, after a
page's own, as Playwright asks them. A request a service worker answers, and a redirect's later hop, are never routed,
as in Playwright. A context gets its route only when a test asks for one, since Playwright answers none of a routed
context's requests from the cache (D62). A refusal's name goes to Playwright as it is. Chromium has an error of its own for each name; Firefox
fails five names as `NS_ERROR_FAILURE` and `addressunreachable` as `NS_ERROR_UNKNOWN_HOST`; WebKit fails every name as
"Blocked by Web Inspector". The page's code reads each one as a failed request.

`PageSession.madeUpReader(field)` names the first document that can read a secret's field and that a made-up response
served, by a route of the page or of its context, or that Retest cannot tell from one (`network-documents.ts`, decisions
D84 and D117): the field's own document, any document of the field's origin in the page's frames, and the same in each
page along its chain of openers. Nothing is followed in a context that never has a route; from its first route on,
every page of the context is followed from the moment Retest sets it up, and navigations are heard on the context, so a
popup's first document is known even when it comes before Playwright tells of the popup. A document with no address of
its own (`about:blank`, `srcdoc`) counts as made up when the document that wrote it does, a popup's first one when its
opener's does. A document at an address a route answered with a document earlier in the context counts as made up too:
WebKit gives such a document again from its cache after `unroute`, with an answer that looks like the server's. So does
one Retest cannot tell, which committed before its answer or with none Retest saw. A move within a document keeps its
standing. Lane B6 refuses a secret where such a document can read the field (R1); a real page that runs a script a
made-up response served is not refused.

The proxy is a context option: its server, and the bypass rules joined with commas. Playwright's loopback rule holds
(C-080): a loopback address goes through the proxy unless the bypass rules name a loopback host. A proxy's user name
and password are never passed, and a failure names the proxy by its address alone. A `goto` the proxy failed, rather
than the site, is `setup_failed` naming the proxy (`throughProxy`), in each engine's own words. Two WebKit limits are
refused by name (`networkRefusal`): on macOS WebKit puts a page's proxy in place only after its first requests have
gone, so a proxy is refused there; on Windows WebKit keeps one proxy for the whole browser, so a page whose proxy differs
from an open page's in the same browser is refused.

The records come from the page's `console`, `pageerror`, `request`, `response`, `requestfinished` and `requestfailed`
events, and on Chromium from the context's events of a service worker, which only the context's first collector takes,
so a line of the worker is recorded once however many pages of the context, popups among them, collect records. A message's text is Playwright's preview of each
argument, never `jsonValue()` or `getProperties()`; an object Chromium or WebKit shortened in its preview is `(cut)`, and
Firefox writes an object as `JSHandle@object`. No header is read but the content type, no body, and no HAR. The scope
each capture names is `playwrightScope` in `network-records.ts`.

## Waits set up before their action (lane D4)

The page declares `waitsForEvents`, so the runner takes a wait for a dialog, a popup, a file picker or a download that
`page.waitForEvent()` set up before its action (C-032). Nothing of the arming changes: lane B3's `armDialog`, `armPopup`
and the file pickers and downloads arm the page synchronously as the request arrives, before the test's next command,
and a popup wait takes only a window that input sent after it began let through. On Retest's own drivers the runner
refuses such a wait by name.

## Browsers and targets (lane D5)

A page's context takes the settings a target gives by Playwright's names: `locale`, `timezoneId`, `geolocation`,
`permissions`, `colorScheme`, `reducedMotion`, `forcedColors`, `screen`, `offline`, `serviceWorkers` and
`httpCredentials`. The runner reads each secret they name for the page being opened, and the page's context gets the
value straight from it (R1). HTTP credentials always go with Playwright's `origin`, one origin the secret may go to, so
no other site that asks gets them; Playwright's `send` reaches only its own API requests and is never set. Every setting
holds on all three engines, as measured on Playwright 1.65.1. A permission the engine does not know fails the page and
names it. `serviceWorkers: 'block'` is Playwright's: a page's registration answers with nothing,
and Playwright writes a warning to the page's console, which the console record keeps.

A page with no viewport of its own keeps Playwright's default, 1280 by 720, shown or not. A device by name is Playwright's,
with the screen size its table gives, which its type leaves out. `setViewportSize` changes the width and height of the
open page and nothing else. A saved state reads IndexedDB with the rest, each record's parts kept as the JSON text
Playwright gave, and gives it back to a new context; an origin with no database keeps no `indexedDB` part. A Chrome or
Edge target starts through Playwright's channel, and a browser that is not installed says how to install it, with the
Playwright release the driver runs.

Never asked for: `extraHTTPHeaders`, which Playwright sends to every site a page asks; `clientCertificates`, which
Playwright serves through a proxy of its own that makes the browser accept every site's certificate; `recordHar`,
`recordVideo` and a trace. The config refuses each by name.

## Navigation and page reads (lane D6)

`goto`, `reload`, `goBack` and `goForward` take Playwright's `waitUntil`, and `goto` its `referer` (C-065). A move through
history with no entry that way stays where it is and passes, as Playwright's does, and its answer says `stayed`. Each new
document's navigation carries the HTTP status of the response it came from. The page tells its whole address, as
Playwright's `page.url()` gives it, as `address`, and each time it changes through `onAddress`, a new query or fragment
alone included, which is no navigation; the runner hands it, redacted, to the test's `page.url()` (C-066).

A read of the test's (C-069) is a look like any other, through the look engine, with the facts it needs asked for in the
same selector and read in the same task, in Playwright's own world: an attribute, `textContent`, `innerText`, a field's
value, every match's text. Only an element's box is Playwright's own measure, `boundingBox()`, taken right after the
look, since it is relative to the main frame's viewport whatever frame the element is in. R1: a password field's value,
and the value or the text of a field a secret was typed into, are never read; after every secret fill the driver notes
the field in its document's look engine (`markSecretField`), and a read of it answers `withheld` in place of the fact,
and keeps the field's value out of its own look too. The engine also leaves out every fact of such a field or a password
field that can hold what was typed (`withholdTyped`), and gives a look's text with `[withheld]` in place of a secret
field's (`textWithheld`). Before each look of a page with frames, every frame notes its password fields
(`notePasswordFieldsInFrames`), and a field that takes a password field's place, by a name it shares or by its place,
counts as one (docs/rules.md, R1). The waits are the runner's; the driver keeps one of them, a load
state of the page's document, with Playwright's `waitForLoadState`, which the runner sends once no other document is on
its way.

`focus()` goes only where a person could put the focus (R7, C-070b): the readiness read of the actions lane, in
Playwright's own world, waits until the element is visible, enabled and not covered at its centre; then one more such
read checks it again, moves the focus in the same task and reads that the element kept it. `blur()` and
`scrollIntoViewIfNeeded()` are Playwright's own. None of these goes through the guard on input, since none clicks or
types. `clear()` reaches the driver as the `fill('')` it is.

## Electron (lane B8)

An Electron app runs on Playwright's Electron support, `_electron.launch` with the app's own binary (`launchElectron` in
`electron.ts`). With `RETEST_DRIVER=playwright` the browser pool starts every Electron target with it, as it started
them on Retest's own Chromium driver before.

### What Retest adds to Playwright's launch

Given a binary, Playwright adds none of these, so Retest does (`electron-launch.ts`):

- **Its own environment.** This process's, with the variables the secrets and the AI judges read left out, and
  `ELECTRON_RUN_AS_NODE`, Electron's five logging variables and `NODE_OPTIONS` too. Playwright would hand the app the
  whole of `process.env`.
- **A data folder.** A new one for each launch, removed once the app's processes are gone, or the `userDataDir` the
  config names, which stays as the app left it.
- **The sandbox on.** `chromiumSandbox: true`; Playwright turns Chromium's sandbox off on Linux unless asked.
- **Chromium's fake keychain on macOS** (`--use-mock-keychain`), so the app's safe storage never reaches the login
  keychain, and **its basic password store on Linux** (`--password-store=basic`), so it never reaches the person's
  keyring either. Electron on Linux is not part of 0.6.0 (C-099), so no run proves the Linux line yet.
- **Refusals before anything starts.** A binary whose files name no Electron release and which holds no Electron fuses
  is not Electron. A build whose `EnableNodeCliInspectArguments` fuse is off cannot be launched this way, since
  Playwright drives the app through its Node inspector, which that fuse closes. A packaged app, one that carries its
  own app (`app.asar` or an `app` folder among the resources beside its binary), runs that app in place of `appPath`,
  and testing one stays out of 0.6.0 (C-099). On Linux, which stays out too (C-099), every Electron app is refused, and
  the target runs on macOS and Windows. Each is refused by name, at once, as a launch error.
- **A hold on the app's start.** Retest writes a small file of its own, in a folder only this user can open, and loads
  it into the app's main process before the app's code (`-r`). It keeps the app from its `ready` until Retest listens to
  its windows and has put lane B6's guard into the app's context, then Retest lets it go. So every window's first
  document has the guard and is heard from its start: a dialog it shows as it loads is answered and told, and what the
  app prints once it is ready reaches its log. It is modelled on the loader Playwright uses for its own Electron build,
  which Playwright releases before Retest could listen; Retest's changes no switch of the app's Chromium and takes
  Retest's own arguments out of the app's `process.argv`.
- **Signals stay Retest's.** Playwright adds handlers for Ctrl-C, SIGTERM and SIGHUP for an Electron app whatever it is
  asked, and its Ctrl-C handler ends the whole process with code 130. Retest takes the ones it added away after the
  launch.
- **The app's output** goes through the run's redactor into the app's log, from the moment the launch returns. What the
  app printed before, while Playwright started it, Playwright keeps to itself; the log says so on its first line.

### The two ports, and who can reach them

Playwright starts the app with `--inspect=0` and `--remote-debugging-port=0`, so the app listens on two TCP ports where
Retest's own driver used a private pipe. Measured by `tests/integration/driver-playwright-electron.test.ts` on macOS
and Windows (Linux has no Electron run yet):

- Both listen on `127.0.0.1` only, and neither answers on the machine's network address. Both close with the app.
- **The Node inspector of the app's main process.** A program that knows its address can run any code in the main
  process, with the app's rights. Retest adds `--inspect-publish-uid=stderr`: the address, which holds a random id, is
  printed on the app's stderr, which only Retest's process reads, and the inspector's own lists answer 404. A program
  without the address is refused, and on macOS another user of the machine got no address either.
- **Chromium's debugging port.** It answers any program on the machine while the app runs, another user included
  (measured as `nobody` on macOS), and its lists give the address of every window. Through it a program can read and
  drive every window: what a page shows, what a test typed into a field, the app's storage. Nothing on Playwright's
  launcher closes it: Playwright needs the port, and Retest found no switch of Chromium's that hides its lists. This is the weakening
  the move to Playwright brings, against today's pipe.

### Windows

Each window is a page of this driver (`ElectronWindowPage`, `electron-page.ts`, a `PlaywrightPage`), so every look,
action, dialog, file picker, download and record a page lane builds works in it. The app's first window is the test's
page, given once; disposing it quits the app. It is given once its document has loaded, or after ten seconds as it is,
so a dialog the document shows as it loads is answered before the test's first command, written down, and fails
nothing; Playwright gives the window once its document has committed, which can be before its scripts ran. `page.popup()` on a window takes the next window that belongs to it: one
its document opens, or one the app's main process makes. R8's window part is a browser's, so it does not apply: a
person's Electron app blocks no window, and an app opening one by itself is ordinary desktop behaviour. A window a
document opens on the back of a click goes to the wait as a browser's popup does; one with no input of Retest's behind
it is kept, recorded, and goes to a wait by the rule a main-process window follows (`UnaskedWindows` in
`page-events-windows.ts`). R8's dialog and file picker parts hold in Electron as everywhere. Playwright
tells of a window only once it has set it up, which can be after the next action began, so a main-process window is
placed in time by the number Electron gives each window it makes (`electron-windows.ts`): it goes to a wait only when
it was made after the first action since the wait began. A window made earlier, or on a timer while the test did
nothing, stays the app's, unreachable, as today. Several windows of an app may wait at once.

`goto` opens an address in a window, as on a browser's page (C-090); R1's origin rule, held in the runner, still decides
where a secret is typed. Frames, made-up responses, console and network records and the recorder are the page lanes';
they reach Electron windows as those lanes build them.

### What stays out of a test's reach

`electronApplication.evaluate`, `evaluateHandle`, `browserWindow` and `process`, and the app's native dialogs and
menus: the runtime holds the `ElectronApplication`, and no member of the contract reaches it. Raw Playwright access stays
refused for Electron this round: the Electron declaration leaves `raw` out. Retest itself reads, in the main process, its process id, its Electron and Chromium
releases and user agent, the number of its newest window and of a window, and whether a window is in the default
session; and it lets the app go from its hold. Nothing it runs there acts on the app.

### Sign-in state, downloads, closing, records

- A saved sign-in state stays out of 0.6.0 (C-096): the Electron declaration lists no `savedState`, so the runner refuses
  a page that would start from one with the one error, in the app's words ("an app that keeps its own storage", with
  `userDataDir` as what to do instead), and the driver refuses it the same way before anything is restored. The runner
  refuses a setup on an Electron app before it runs.
- Downloads are Playwright's (`acceptDownloads`): lane B3 saves each into the session's folder. A first window in a
  session of its own, as a partition makes, refuses a wait for one by name, as today. Before a page names a folder, or
  with none, a download lands in Playwright's own temporary folder of the launch, which Playwright removes as the app
  quits; Retest's own driver refused it.
- Closing is Playwright's `close()`, which asks the main process to quit, within Retest's close grace; then whatever is
  left of the app is ended: its process group on macOS and Linux, and on Windows, where Playwright starts the app
  through a shell, the shell's whole tree and the main process. Retest's data folder goes once they have.
- `windows.json` records every window Playwright told of, with its opener, when it opened and closed, and the page of a
  test it became; `browser.started` records the Electron and Chromium releases and the user agent the main process
  gives, and the main process's id (on Windows not the shell's).

## Raw Playwright access (lane D9)

A test declared with `{ raw: true }` takes Playwright's own page with `page.raw()`, by the route probe A5 measured on all
three engines and systems (D31). `raw.ts` holds the driver's part, and its head lists the probe's eight conditions and
where each is held.

- The runner launches one browser for each app of a raw test, through the browser pool's `ensureOwn`, with
  `shareable: true` on the launch, and closes it with the test. Only such a browser has `shareRaw`; the shared browsers
  of every other test have none, so a raw test's process never joins one.
- `shareRaw` binds the browser (`browser.bind()` on Retest's own connection to its browser server). Playwright picks the
  socket's folder from this process's environment and `os.tmpdir()`; Retest changes neither. On Linux and macOS it makes
  that folder first, 700, checks that no other user can change a folder above it, and binds outside every launch's
  window of `os.tmpdir()` (`outsideLaunches`). An unsafe folder is refused by name, and nothing is bound.
  Retest then removes the file bind writes into Playwright's folder of bound browsers, which names the endpoint and holds
  the launch options, and connects a second client of its own to the endpoint before the test's process can. Retest's
  own connection to its server is isolated, and hears no context another client opens; the second one does, and answers
  a dialog in a context the test opened that nobody answered.
- From the share on, the browser's pages are in raw mode (`RawState.shared`). A dialog that opens while no command of
  Retest's runs is left to the test for a second (`rawDialogGraceMs`), written in the log as it opens; one the test
  answers goes through, one nobody answers is dismissed and fails the test as an unwaited dialog (R8). A window with no
  input of Retest's behind it is kept, and a file picker nothing of Retest's armed is left to the test. A dialog that
  opens during a command of Retest's still fails that command.
- The guard on input is installed shareable in such a browser's context (`installGuard(context, true)`), and is as
  strict as anywhere until the share. `shareRaw` then calls `letStraysPass` on each of Retest's contexts before the
  endpoint leaves the process: a script added to the context and a command through the bridge to every open document
  tell the guard that a key or text no arming of Retest's is behind goes on, since it is the test's own typing. A raw
  test that never calls `page.raw()` keeps R7 whole. Armed input is guarded as ever.
- The driver declares `raw` on Chromium, Firefox and WebKit on every system; its Electron declaration does not.

## Running it

On GitHub: `gh workflow run ci.yml --ref <branch> -f ref=<branch> -f suite=integration -f platform=linux-x64 -f driver=playwright -f files="tests/integration/browser-navigation.test.ts"`.
On Linux the image adds Playwright's Firefox and WebKit builds when the switch is set. Chromium runs at
`RETEST_TEST_BROWSER` on either driver. `tests/integration/firefox-browser-navigation.test.ts` and the other per-engine
files run a shared suite on Firefox or WebKit; with the switch they run on every system.
