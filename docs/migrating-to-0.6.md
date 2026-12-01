# Moving to 0.6

Retest 0.6.0 runs on Playwright. The `playwright` library drives Chromium, Firefox and WebKit, and Retest's own browser
drivers are gone. Retest is still the runner: it looks before every action, judges every check and holds the nine
[trust rules](rules.md).

This page is for a project whose tests were written for 0.5.2. It lists every change such a project can meet, in the
order you meet them: installing, running the same tests, a step now refused, running Retest from a program, and reading
the results. Each item says
what changed, shows a short example, and says what to do. Most tests run unchanged.

The [changelog](../CHANGELOG.md) lists what 0.6.0 adds.

## Installing

### Playwright comes with Retest, pinned

Retest depends on `playwright` at exactly 1.65.1, and npm installs it with `playwright-core` beside Retest. Retest reads
the wording of that release's messages, so it takes no other.

```sh
npm install --save-dev @rehearsal-labs/retest@0.6.0
```

**What to do:** nothing for Retest. If your project also uses Playwright at another release, both stay installed, each
with its own browsers.

### One command gets a browser

Installing Retest downloads no browser, and `retest install chromium`, `firefox` and `webkit` no longer fetch Retest's own
pinned builds. Playwright's installer does, for the release Retest pins:

```sh
npx playwright@1.65.1 install --with-deps chromium
```

Name `firefox` or `webkit` in the same way. A run whose browser is missing fails at setup with that command, and
`retest init` names it for the target it writes. TODO(gates): what `retest install chromium` itself does in 0.6.0, which the deletion of the old drivers decides.

**What to do:** run that command once on each machine and in CI, for each engine your targets use.

### The variables for Retest's own browsers are gone

`RETEST_CHROMIUM`, `RETEST_HEADLESS_SHELL`, `RETEST_WEBKIT_BUILD`, `RETEST_FIREFOX_ROUTE` and `RETEST_DOWNLOAD_MIRROR`
no longer do anything, and neither does Retest's own browser cache. Firefox and WebKit are Playwright's own builds, not
Mozilla's Firefox 158.0.1 or WebKit build 2359.

```ts
// Still works for a Chromium of your own:
chromium({ executablePath: '/opt/chromium/chrome' })
```

**What to do:** remove those variables from your CI. To keep browsers in a folder of your own, set Playwright's
`PLAYWRIGHT_BROWSERS_PATH` when you install them and when you run.

TODO(gates): which program a headless `chromium()` target runs on 0.6.0, and what a target's `headlessShell` option
does there, which the deletion of the old drivers decides.

### A TypeScript project needs Node's types

`page.raw()` returns Playwright's own `Page`, so Retest's published types import `playwright`, whose declarations name
Node's modules. Without `@types/node`, a type check with `skipLibCheck: false` fails inside Playwright's files:

```
Cannot find name 'child_process'. Do you need to install type definitions for node?
```

**What to do:** add `@types/node` to `devDependencies`, or set `skipLibCheck: true`. A project `retest init` set up has
both.

### Installing with no network

Before, a packed Retest installed from its tarball alone. Now `npm install --offline` fails with `ENOTCACHED` for
`playwright` unless the two packages are there too.

**What to do:** where there is a network, run `npm pack playwright@1.65.1 playwright-core@1.65.1`, carry both tarballs
with Retest's, and point your project's npm `overrides` at them. Install the browsers with
`npx playwright@1.65.1 install` where there is a network, and carry them in `PLAYWRIGHT_BROWSERS_PATH`. Taking the
packages from npm's cache alone has not been tried.

### Recording needs no Rust and no ffmpeg

A browser's video is made in Retest's own process with Playwright's ffmpeg. Videos are VP9 in WebM, and thumbnails and
fitted frames are PNG, where 0.5.2 wrote JPEG.

```
artifacts/<attempt>/<app>/recording-1.webm
artifacts/<attempt>/<app>/thumbnail-recording-1.png
```

**What to do:** nothing for browsers. A program that opens these files by name reads `.png` thumbnails, and a player
must play VP9. Phones and Mac apps keep Retest's own recorder, so `retest install media` and the `media` option of
`runFiles` stay for them.

## What runs differently, with no change to a test

### The default window is 1280 by 720

A target with neither `viewport` nor `emulate` opens a page of 1280 by 720. Retest's own drivers kept the browser's own
window, such as 780 by 437 on Linux.

**What to do:** a check that read a width, or a screenshot baseline taken with no viewport, changes once. Give the
target a `viewport` to keep another size.

### Three devices have Playwright's sizes

`emulate` takes any of Playwright's devices by name. For three names Retest's own table shared, Playwright's sizes win:

| Device | 0.5.2 | 0.6.0 |
| --- | --- | --- |
| `'Pixel 9'` | 412 by 923 at 2.625 | 360 by 732 at 3, screen 360 by 808 |
| `'iPhone 17'` | 402 by 874 | 402 by 681, screen 402 by 874 |
| `'iPad Pro 11'` | 834 by 1210 | 834 by 1194 |

`'Galaxy S24'` keeps 360 by 780 at 3. The user agents are Playwright's: an Android device names the Chrome release in
Playwright's table, no longer the running browser's.

**What to do:** look again at a test that read a width or compared a picture on those three devices, and write its
baselines again.

### Chrome and Edge are looked for only where they install by default

`chrome()` and `edge()` start through Playwright's channels, which look only at each browser's default place, such as
`/opt/google/chrome/chrome` on Linux. Retest's own search also tried `/usr/bin/google-chrome-stable` and others. A
channel that is missing fails with the command that installs it.

**What to do:** install Chrome or Edge where it installs by default, or name the program with `executablePath` on a
`chromium()` target.

### `--browser` names an engine

`retest run --browser chromium`, `firefox` or `webkit` runs on that engine. A path still runs as a Chromium.

**What to do:** a program named `chromium` in the current folder is now `--browser ./chromium`.

### A check about one element fails at once when several match

Every check about one element, after `.not` too, fails `ambiguous` on the first look that finds several. 0.5.2 kept
looking until the time ran out. `toBeHidden()` now needs one element as well: with several matches it fails, where 0.5.2
passed when none of them showed.

```ts
// The page has two "Delete" buttons.
await expect(page.getByRole('button', { name: 'Delete' })).toBeVisible() // fails ambiguous at once
```

**What to do:** name the one element, with a test id, a finder inside its row, or `filter()`.

### Text is compared as Playwright's checks compare it

A string in `toHaveText()` and `toContainText()` drops zero-width spaces and soft hyphens on both sides, then is trimmed
with each run of spaces read as one. A `RegExp` in `toHaveText()`, `toContainText()` and `toHaveTitle()` meets the text
as the page has it, with its spaces and line breaks.

```ts
await expect(status).toHaveText(/^Saved \d tasks$/)   // 0.5.2 passed on "Saved   3 tasks"; 0.6.0 fails
await expect(status).toHaveText(/^Saved\s+\d tasks$/) // passes on both
```

A failure's comparison sentence says how it compared.

**What to do:** write `\s+` where a pattern meets runs of spaces or line breaks.

### Finders read the page as Playwright does

Roles and names come from Playwright's role engine on every engine. Most lookups find what they found before. These
differ:

- `getByLabel()` also finds a hidden field, and a button the label names.
- `getByText()` finds a button or a submit input by its value.
- `getByRole()` finds an element inside `inert`.
- A table row is found by a name made from its cells: `getByRole('row', { name: 'Ada Lovelace admin' })`. 0.5.2
  refused it.
- A date, time or number field with a list is a `textbox` or a `spinbutton`, no longer a `combobox`. An option with a
  `label` attribute is no longer found by that label. An image with `alt=""` is found by `presentation`.
- A name that differs from the page only by a zero-width space or a soft hyphen now matches.

Names and text still match whole and case-sensitive unless the test says `exact: false` or gives a `RegExp` (R9).

**What to do:** a finder that now matches more than one element fails `ambiguous`; narrow it.

### Matches inside a shadow root come after the page's own

When an open shadow root holds some of a locator's matches, Retest lists them after the matches in the page's own
document. For buttons one, two (inside a shadow root) and three, the matches are one, three, two. Retest 0.5.2 listed
them as the page shows them, one, two, three.

```ts
const buttons = page.getByRole('button')
await buttons.first().click()   // one
await buttons.nth(1).click()    // three
await buttons.last().click()    // two
await expect(buttons).toHaveText(['one', 'three', 'two']) // ['one', 'two', 'three'] fails
```

**What to do:** check a test that picks by place among matches that cross a shadow root, and pick by name instead.

### `toBeChecked()` and `toHaveValue()` follow a label

`toBeChecked()` reads the control a `<label>` names, the checkbox, radio or button the match is inside, and
`aria-checked` on an option, a tree item and the menu kinds. `toHaveValue()` on a label reads its control.

```ts
await expect(page.getByText('I agree')).toBeChecked() // 0.5.2 failed as "not a checkbox"; passes once it is ticked
```

**What to do:** nothing, unless a test relied on those failures.

### `aria-disabled` counts only on roles that take it

`toBeEnabled()` and `toBeDisabled()` read `aria-disabled` as Playwright does. A plain `<div>` inside an `aria-disabled`
container is enabled. The text inside a disabled button is disabled, since the button around it is read.

**What to do:** check a test that read the enabled state of an element without such a role.

### A field takes more as `fill()`

`fill()` writes into a `contenteditable` element. A line break into a one-line field is kept as a space, and a textarea
keeps it. A date, time, month, week, range or colour field is set by script, as Playwright sets it, and the step says
`input: 'script'`; a value the field does not keep fails, naming what it holds. Each of these failed in 0.5.2. On
Firefox, `fill()` now puts the text in at once, as on the other engines, where 0.5.2 typed each character as a key.

**What to do:** nothing.

### `goBack()` with nothing to go back to passes

`goBack()` and `goForward()` with no page that way send nothing, stay where they are and pass, as Playwright's do. The
step records `stayed: true`. 0.5.2 failed them as `not_actionable`.

```ts
await page.goto('/tasks')
await page.goBack() // passes, and the page is still /tasks
```

**What to do:** a test that expected the failure checks the address instead.

### `page.url()` gives the whole address, at once

`page.url()` returns the whole address, query and fragment included, with no `await` needed; an `await` still works.
0.5.2 gave only the site and the path. A value Retest knows as a secret shows as its placeholder, such as `{{token}}`.
A token in the address that no secret declares is readable by the test. `page.title()` gives the whole title, where
0.5.2 cut it to 300 characters.

```ts
expect(page.url()).toBe('http://127.0.0.1:4173/tasks?filter=done#top')
```

**What to do:** a value check on `page.url()` compares the whole address now. Declare as a secret any token the test
must not read.

### A call's own `timeout` can lengthen its time

A call's `timeout`, and a check's, sets that call's time, longer or shorter, inside the test's time. 0.5.2 cut a longer
one to the default without a word. `page.setDefaultTimeout()` and `page.setDefaultNavigationTimeout()` set it for a page.

```ts
await expect(page.getByText('Report ready')).toBeVisible({ timeout: 30_000 }) // now waits up to 30 s
```

**What to do:** look at long `timeout` values that 0.5.2 quietly shortened; they now wait as long as they say.

### Screenshots take Playwright's defaults

`toHaveScreenshot()` stops the page's animations, hides the text caret and takes the picture at CSS scale, unless the
check says otherwise. An element past the edge of the viewport is scrolled into view first, where 0.5.2 failed it. These
baselines written by 0.5.2 change:

- Chromium pages at a device scale factor above 1: the picture is now at CSS scale, so the check fails at once, naming
  both scales.
- Pages with a caret in a focused field, or an animation running when the picture is taken.
- Firefox and WebKit pages, whose 0.5.2 baselines record no scale.

```sh
retest run --update-screenshots
```

**What to do:** write those baselines again with the command above, look at them, and commit them. To keep a Chromium
baseline at the device's scale, give the check `scale: 'device'`.

### A test with no checks passes with a warning

A test with no checks used to fail as `no_assertions`. It now passes with a warning, and so does a test whose checks
never looked at the page, such as one that checks only values or only an AI check, which 0.5.2 passed clean:

```
    ! saves without checking the result  412 ms  passed with a warning
      Warning: R2 must-check
      There are no checks in this test.
      Add an expect() on the page for what the person should see at the end.
```

The run stays green with exit 0, and a Warnings block at the end says Retest does not accept these tests as proof. A
check that passed because nothing matched, such as `toBeHidden()`, did look at the page and gives no warning.

```sh
retest run --strict
```

A strict run, with `--strict` or `strict: true` in the config or in `runFiles`, exits 2 when a test passed with a
warning, and refuses a test that asks for raw access.

**What to do:** add a check of the page to each warned test. Turn `strict` on in CI when green must mean proof.

### A page's own routes no longer answer its popups

A route added with `page.route()` answers that page and its frames, never a popup it opens, which has routes of its own.
0.5.2's page routes also answered the popups. A route of the context answers both:

```ts
await page.context().route('/terms', { contentType: 'text/html', body: '<h1>Terms</h1>' })
```

**What to do:** move a route a popup needs to `page.context().route()`.

### Route patterns follow Playwright's rules

A glob that starts with neither `*` nor a scheme is read against the app's base URL, so `/api/tasks` now matches that
address. A glob takes `{a,b}` and `\`, and `status` is any whole number. 0.5.2 refused a relative glob and a status
outside 200 to 599.

**What to do:** nothing, unless a glob relied on the old reading.

### More runtime errors count

A promise rejected on Chromium or Firefox is recorded as an uncaught error, since Playwright does not say whether the page
handled it later. A strict `runtimeErrors` rule counts it, where 0.5.2 left out an error marked `handledLater`. A console
message's text is Playwright's preview of each argument, and Firefox writes a logged object only as an object.

**What to do:** a test under a strict `runtimeErrors` rule that now fails points at a promise the page rejects.

### A member Retest leaves out fails by name

A member of Playwright's page, locator, context, frame locator or test object that Retest leaves out fails as
`unsupported` at the line that used it, with why and what to use instead. 0.5.2 failed such a call as "is not a
function".

```
page.evaluate() is not in Retest: a script in the page could read a typed secret. Check what the page shows with expect() instead. Raw Playwright access has page.evaluate(): give the test { raw: true } and call page.raw().
```

**What to do:** use what the sentence names, or raw Playwright access, which a strict run refuses.

### A refusal reads in three lines

Every refusal of a rule names the rule, says what happened, and says what to do. Its class is unchanged, and
`details.rule` carries the rule.

```
Refused: R7 real-input
click() has no force option: Retest acts only on an element a person could reach.
Wait for the element with expect(), or close what covers it first.
```

A click that timed out because its element stayed disabled, hidden or moving is Playwright's own wait running out: it
fails `not_actionable` with that reason and names no rule. A cover that stays names R7.

**What to do:** a program that matched a refusal's words matches the class and `details.rule` instead.

### Firefox shows no visited links

Retest turns off Firefox's history, closed pages and field values, so a typed secret stays in no file of its profile. A
link to a page already visited no longer shows as visited on Firefox.

**What to do:** a check of a visited link's style on Firefox no longer holds.

### What a killed run leaves

A run killed outright leaves no browser and no app server running. Retest's own launch folders a killed run leaves are
removed at the next launch. 0.5.2 kept a dead run's browser profile.

**What to do:** nothing.

## What is refused that 0.5.2 allowed

### A drag on a page that stops every `dragstart`

On Chromium, a page whose own listener stops every `dragstart` before anything else hears it gets no drop. Playwright
never hears such a drag begin. Retest 0.5.2 carried the drag to its drop.

```
Could not drag getByTestId('stopped-card') to getByTestId('stopped-zone'): the page began an HTML drag, and no drag event reached getByTestId('stopped-zone'), so nothing was dropped.
```

Chromium keeps the drag it held, so every later click on that page fails as `outcome_unknown`.

**What to do:** let the page's own `dragstart` listener stop only what it must, or drag with raw Playwright access.

### A secret where a made-up document can read the field

0.6.0 refuses a secret wherever a made-up document could read the field it goes into: the field's own document, a frame
of the same site, a page along the chain of openers, a page this one opened, a page opened beside it that can reach it by
name, and a page at an address a route served earlier in the test. A document Retest cannot tell about counts as made up:
in a test with routes, one a service worker served, and a `blob:` or `data:` document.

```
Refused: R1 secret-stays-out
Could not fill getByLabel('Password') with {{password}}: a page this one opened at http://127.0.0.1:4173/helper shows a made-up response, and Retest never types a secret where one can read it. Retest did not type it.
Type the secret on a page the app's own server sent, with no route or HAR answering it in this test.
```

`details.check` is `made-up-reader`, and `details.reader` names the document.

**What to do:** type the secret on a page the app's own server sent, in a test whose routes serve no page of its site.

### A made-up page after a secret is typed

Once a secret is typed into a page, no route serves a made-up document of that site to a page that could read the field,
for the rest of the test. The request is blocked, and the test fails under R1.

**What to do:** make up that page in a test that types no secret on its site.

### A window the page opens with no input, on Firefox and WebKit

Retest's own Firefox and WebKit drivers kept a window the page opened with no click. On every engine now, a window is
kept only on the back of a click, a tap or a key Retest sent to that page in the last five seconds, one window for each.
Any other window is closed, written to the browser's log, and a wait for it fails. Its first request still reaches the
server once. A window an Electron app opens by itself is kept.

**What to do:** open the window from the click that should open it, and wait for it with `page.popup()` or
`page.waitForEvent('popup')`.

### A file picker after the last action

A file picker the page opens after the test's last action fails the test, placed at that action, with
`details.rule: 'R8'`.

**What to do:** wait for the picker with `page.fileChooser()` or `page.waitForEvent('filechooser')`, or check why the
page opens it.

### A CSS comment, or an escape in a pseudo-class name

`locator()` takes one plain CSS or one XPath selector, read as Playwright reads it. A CSS comment, and an escape inside a
pseudo-class name, are refused by name, since they can hide one of Playwright's own pseudo-classes, such as
`:has-text()`, which matches part of a text in any case.

```ts
page.locator('li:/**/first-child') // refused
page.locator('li:first-child')     // taken
```

**What to do:** take the comment out of the selector.

### An Electron app built with its inspector fuse off

Electron apps run on Playwright's Electron support, which needs the app's Node inspector. A build with that fuse off is
refused by name before anything starts. 0.5.2 drove such an app over a private pipe. Retest gives the app a fresh data
folder, and on macOS the fake keychain, itself.

**What to do:** test a build with the inspector fuse on, and do not pass a second `--user-data-dir` in `args`.

## Running Retest from a program

### `runFiles` takes no browser launcher of your own

The option to hand `runFiles` a browser launcher, the agent host's `launchers`, and the old driver contract's types on
`@rehearsal-labs/retest/runner` are gone with Retest's own drivers. Every other option of `runFiles` keeps its name and
meaning, and `strict` joins them.

```ts
await runFiles({ files, rootDir, apps, timeouts, outputDir, strict: true })
```

**What to do:** remove a launcher you passed; Retest launches each browser through Playwright.

## The result file

### New keys, nothing renamed or removed

`result.json` and `events.jsonl` keep `schemaVersion: 1`. 0.6.0 adds optional keys only, and no key became required:

| Where | Key |
| --- | --- |
| A test's result and `test.finished` | `warning`, `rawAccess` |
| Each session of `execution.sessions`, and `test.started` | `notEnforced` |
| `action.completed`, `action.failed` | `stoppedEvents`, `unguarded`, `waitUntil`, `referer`, `stayed`, `pointer`, `stroke`, `typed`, `sequentially`, `method`, `values` |
| `navigation` | `status` |
| `observation` | `observed.read`, `valueWithheld` |
| An assertion's `screenshot` | `scrolled` |
| A `route` event and the network records | `scope: 'context'`, `operation: 'removeAll'`, `routeScope` |

A select's `choices` take four new shapes, `{ label, value?, index? }`, `{ value, index? }`, `{ index }` and `{ text }`,
beside the two old ones.

**What to do:** read a 0.6.0 run folder with 0.6.0's own `parse`, `runResultSchema` and `retestEventSchema`, or its
published JSON schemas. Every object still refuses keys its schema does not name, so a reader built from 0.5.2's schemas
refuses a 0.6.0 folder that holds any of these keys.

## For a tool that reads Retest's results

### A passed test never carries a `failure`

A test that passed with a warning has `status: 'passed'`, no `failure`, and an optional `warning`:

```json
{ "status": "passed", "warning": { "rule": "R2", "reason": "no_checks", "message": "Warning: R2 must-check\nThere are no checks in this test.\nAdd an expect() on the page for what the person should see at the end.", "location": { "file": "tests/save.retest.ts", "line": 3, "column": 1 } } }
```

`reason` is `no_checks` or `page_not_checked`. `rule` and `reason` are open strings, so a later kind of warning reads with
today's schema. In a strict run, the run's own failure is class `no_assertions` with `details: { rule, warned }`.

**What to do:** treat a passed test with a `warning` as no proof. `testWarning()` and `isWarned()` from
`@rehearsal-labs/retest/protocol` read it.

### `rawAccess` marks a test that took Playwright's page

```json
{ "status": "passed", "rawAccess": { "loses": ["R7", "R8", "calls", "secrets"] } }
```

**What to do:** never count such a pass as clean proof. `rawAccessUsed()` and `passedWithRawAccess()` read it.

### `notEnforced` names what a driver does not hold

```json
{ "notEnforced": [{ "rule": "R8", "part": "dialog", "capability": "alerts" }] }
```

Absent when the driver enforces every part. Today only agent-device sessions carry it.

**What to do:** show it beside the run, as the reports do.

### New action names

`command` on action events takes four new values: `clear`, `focus`, `blur` and `scrollIntoView`. A double click is a
`click` with `method: 'dblclick'`, and `selectOption()` a `select` with `method: 'selectOption'`.

**What to do:** a reader that switches on `command` handles the four, or reads an unknown one as a plain step.

### A `setup_failed` answer to an action reads `outcome_unknown`

When a driver answers an action with `setup_failed`, the step now ends `outcome_unknown`, since nobody can say whether
the input arrived and the fault is Retest's.

**What to do:** count it as an unknown outcome, never as the app's failure.

### Records that are no longer filled

`runtime_error.handledLater` is gone. `protocol`, `cache` and `transferredBytes` on network records are never filled. A
stopped download carries no byte counts, a download from a link with a target no longer says it started in a popup, and
the page no longer hears `cancel` from a file picker Retest closed on Chromium. `browser.started` may leave out the
browser's process id and user agent. A recording's codec reads `vp9`.

**What to do:** read each of these as absent.
