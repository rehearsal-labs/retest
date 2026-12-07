<!--
Gate C (lane C4): each rule's named test, which passes on Chromium, Firefox and WebKit.
The suite is tests/integration/rules.test.ts; firefox-rules.test.ts and webkit-rules.test.ts run it on those engines.
Each case reaches the part of Retest that holds its rule, so it fails if that part breaks.

| Rule | Test file | Test name |
| --- | --- | --- |
| R1 | rules.test.ts | R1: a secret is never typed on an origin it may not go to, and the refusal names the rule |
| R1 | rules.test.ts | R1: a secret typed on its own origin and shown on the page is in no text of any file the run wrote, a failed check included |
| R1 | rules.test.ts | R1: a secret read from a function after the page showed it is in no text of any file the run wrote, its report and its trace included |
| R1 | rules.test.ts | R1: a secret typed into a field that shows its text leaves no picture of it, and its recording is withheld from the fill on, as Retest records it |
| R1 | rules.test.ts | R1: the browser lives only in Retest's process, never in the test's |
| R2 | rules.test.ts | R2: a pass the test file reports from its own check, which the runner never judged, carries R2's warning |
| R2 | proof-warnings.test.ts | a misspelt test id inside toBeHidden() passes with a warning that names it |
| R2 | proof-warnings.test.ts | a page the test made up passes with a warning that names the route |
| R3 | rules.test.ts | R3: a test whose only passed check is a model's passes with R2's warning, never as proof |
| R4 | rules.test.ts | R4: a click whose browser is killed while the click is with the page is no pass: its outcome is unknown |
| R4 | runner-lifecycle.test.ts (unit) | lost during an action that does not answer in time: its outcome is unknown, reported once |
| R4 | runner-end-of-body.test.ts (unit) | an action still with the page when the process says the test passed fails it as outcome_unknown |
| R5 | rules.test.ts | R5: a failed check the test caught still fails the test |
| R5 | runner-checks-rules.test.ts | R5: a failed check stays in the record when a retry passes, and the test is unsteady, never passed |
| R6 | rules.test.ts | R6: a pass the test's process sends itself, on a look where the element was hidden, is refused by the runner |
| R6 | rules.test.ts | R6: toHaveURL() with a function is refused, since only the runner judges the page |
| R6 | rules.test.ts | R6: a click the test's process sends after it said the test had ended is refused, and the test fails |
| R6 | runner-end-of-body.test.ts (unit) | a command the process sends after it said the test passed fails the test under R6, and the page hears nothing of it |
| R7 | rules.test.ts | R7: force is refused by name, and the page hears no click |
| R7 | rules.test.ts | R7: a press a cover takes at the moment of the click is stopped by Retest's guard and refused, and the page hears no click |
| R7 | runner-before-action.test.ts | R7: a key on a hidden element is refused, and the page hears no key |
| R7 | runner-before-action.test.ts | R7: a key the driver is handed for a field that is not enabled, as one the page disabled after the look, is refused as it goes |
| R8 | rules.test.ts | R8: an alert nobody waited for fails the click that opened it |
| R8 | runner-before-action.test.ts | R8: a file picker the page opens on a timer after the last click fails the test |
| R9 | rules.test.ts | R9: a name that is only part of an element's, in another case, finds nothing and clicks nothing |

A native secret reaches only the named app: tests/unit/runner-native-secrets.test.ts, "a secret is refused, before its
value is read, for an app whose bundle id secretOrigins does not name", for the iOS simulator and macOS drivers.

R1's text cases search the bytes of every file, so they cannot see a secret drawn in a picture; the pictures case reads
Retest's own record of what it withheld. Decoding a recording's pixels is
tests/integration/driver-playwright-pictures-fields.test.ts's.
-->

# Trust rules

Retest holds every test to nine rules. Each one stops a test from going green while the app is broken, or a secret
from leaving the run. This page names each rule, says what it guards against, shows what Retest says when it refuses
something, and says what each rule cannot do.

Two words this page uses: a **look** is Retest reading the page to find an element and its state, and a **record** is
what a run writes down, its events, its result and its reports.

## What a refusal says

When a rule stops a step, the failure starts with the rule and ends with what to do:

```
Refused: R7 real-input
Could not click getByRole('button', { name: 'Pay now' }): another element, <div class="cookie-banner">, was on top of it each time Retest pressed. Retest stopped each press before the page received it.
Close what covers it first, or check that it belongs there.
```

- The first line names the rule: its id, then its name.
- The second line says what happened.
- The last line says what to do.
- The failure keeps the class it always had, such as `not_actionable` or `usage`, so a program that sorts failures by
  class reads it as before.
- `details.rule` carries the id, as `"R7"`, for a program to read.

A test that passed without proving anything gets a warning in the same form, and passes:

```
Warning: R2 must-check
There are no checks in this test.
Add an expect() on the page for what the person should see at the end.
```

The terminal report, the agent report, the HTML report and `retest inspect` print these lines where the failure is.
`inspect`'s timeline names the rule beside a failed step's class.

A refusal that is not a rule keeps its own form: a capability a driver lacks starts with `Not supported:`, and a call
made the wrong way is a `usage` failure that says what to write.

## The nine rules

### R1 secret-stays-out

Retest types a secret itself, so a test never needs its value, and Retest keeps it out of everything it writes.

The test names a secret with `secret('password')`. Retest types it, and writes `{{password}}` in its place everywhere.
The test's process runs as the same user beside Retest, without the variables secrets are read from. The two
processes guard against accidents and against tests written carelessly, by a person or by a coding agent. They are not
a sandbox: a test that sets out to read the config or the environment can.
A secret is typed only on the origins it may go to: those of the apps' base URLs, and any `secretOrigins` lists for it.

```
Refused: R1 secret-stays-out
Retest did not type the secret "password": the page is on http://localhost:3000, and it may be typed only on http://127.0.0.1:3000.
Add the origin to secretOrigins if it belongs there.
```

**Pictures.** A screenshot check while a typed secret may still show on screen is refused under R1, and no picture is
kept. A password field's pictures are kept, since the browser draws dots. A field that shows its text is withheld
from just before the first key until Retest sees it empty, gone or hiding its text again. Another document does not end
it: an engine can keep the old document on screen until the next one renders, and a view transition keeps it there for
as long as the transition runs, so a field whose document went stays withheld until the next document has painted, or
has rendered and a second has passed, with no view transition running in it. A field emptied or taken out while a view
transition runs in its document stays withheld until the transition ends. A browser also puts back what a text field
held after a reload or a move through history. From the moment a secret could be on the page outside its own
field, until the test ends, Retest looks at the page every 40 ms and keeps a picture only once a look after it found no
field showing a secret typed there. A field the page or the browser puts back is withheld again, with no new fill.

**Values.** Retest never writes down what a password field holds, or a secure text field of a phone or Mac app, even
when it is empty: the record says the value is withheld. A field Retest typed a secret into is written down only when
it is empty or holds nothing but `{{name}}` placeholders. A read never gives the test such a value: `inputValue()` and
the other reads of such a field are refused under R1. A check of the value, as `toHaveValue()`, still judges the real
value, inside Retest's own process.

Retest also leaves out what such a field gives away beside its value, in every record and every answer to the test:

- `value`, `aria-valuetext` and `aria-valuenow`, always.
- Any other attribute, a style property or the id, when it holds the field's value: at least four letters or digits,
  in any case. A `data-` attribute that holds something else, such as `data-state="invalid"`, is read as usual.
- The text of an editable element or a textarea Retest typed a secret into. Where such a field is part of an element's
  text, the record writes `[withheld]` in its place, and a check's message says what `[withheld]` stands for.

A check of a fact Retest left out fails and says why, never with the value:

```
Retest does not read the attribute "maxlength" of a field it typed a secret into: it holds what the field holds, which Retest never writes down (R1).
```

**Which fields count as password fields:**

- On a web page, a field whose type is `password`, now or at any earlier look of its document, in every frame
  and every open shadow root. A field that takes a password field's place counts too, as when a "show password" button
  swaps in a text field: it takes the place when it shares the password field's name, id, label, `aria-label` or
  placeholder, or when it stands where a password field stood that left the page, in the same parent. When in doubt,
  Retest counts it.
- On a phone or a Mac app, a secure text field, now or at any earlier look of the session, and a field that has its
  identifier, or its label, placeholder and place.

**Made-up pages.** A secret is refused where a page a made-up response served could read the field, such as a page a
route answered. The failure says which page: `details.check` is `made-up-reader`, `details.reader` names it, and
`details.address` is its address.

| `reader` | The page that can read the field |
| --- | --- |
| `field` | The field's own page |
| `frame` | A frame of the page, of the field's site |
| `opener` | A page along the chain of pages that opened this one |
| `popup` | A page this one opened |
| `by-name` | Another page opened from the same pages, which can reach this one by name |
| `served-before` | A page at an address a route served earlier in this test, which the browser can show again from its cache |
| `untold` | A page Retest saw no answer for, so it cannot tell whether a made-up response served it |
| `service-worker` | A page a service worker answered, in a test with a route, which may have filled the worker's cache |
| `created` | A `blob:` or `data:` page a script made, in a test with a route: Retest cannot tell which page wrote it |
| `site-worker` | On Chromium, a service worker of the field's site, in a test with a route: it may serve a page a route put in its cache |

A page counts when it is of the field's site, not only of its origin: pages of sibling hosts, such as `app.example`
and `login.app.example`, can read each other. An address by IP is a site of its own.

Retest asks before the first key and again at the moment of typing. From then until the test ends, no route serves a
made-up page of the field's site to that page, or to a page linked to it, even after it opens another document. The
request fails, and the test fails under R1, with `details.check: made-up-after-secret`. A route that answers with a
script, data or a picture is served as before.

```
Refused: R1 secret-stays-out
context.route('**/help') made up http://127.0.0.1:3000/help, after {{password}} was typed into a page whose fields a document there could read. Retest did not serve it, so the page saw a network error.
Make up http://127.0.0.1:3000/help in a test that types no secret on its site.
```

Service workers, in a test with a route:

- A page a service worker answered counts as made up, since a route may have filled the worker's cache. So does a
  `blob:` or `data:` page a script made. An app that builds its frames from `blob:` addresses gets its secret refused.
- After the secret is typed, a route does not answer a service worker's own request of the field's site with a page,
  and a page a service worker answers into the field's windows fails the test under R1 and names the worker.
- On Chromium, where a route can fill a worker's cache, the secret is refused before any key while a service worker of
  the field's site is registered. On Firefox and WebKit a route never reaches a worker's own requests, so they keep the
  check after the secret.
- Give the target `serviceWorkers: 'block'`, or type the secret in a test with no route.

What R1 cannot do:

- It cannot stop an app from showing a password on screen, where a picture holds it.
- It is not a sandbox. The test's process runs as the same user beside Retest, so a test that sets out to read the
  config, call a secret's function or read the environment Retest was started from can.
- It cannot stop test code that sets out to read a secret through a page the test controls, and a real page that runs
  a script a made-up response served is not refused.
- A secret from a function is hidden only from its first read on, at the first fill that uses it. Text the page showed
  before then, such as the value on a settings page, is written as it was. When the run ends, Retest hides the whole
  value in every file of text the run wrote: its events, its result, its logs, its diagnostics, the records an AI check
  was given, and the report and trace made from them. What went out before then cannot be taken back: the events
  printed while the run goes, the test file's own output the human report prints as it comes, what an AI check's judge
  was sent, and a download kept. Nor can these:
  - Text Retest cut at a length before it knew the value keeps the part before the cut, as a quote of page text cut at
    200 characters in a failure's message does. The cut cannot come later: each event is written and printed as it
    happens, already cut, and keeping it whole until the end would put the whole value in the file and the stream.
  - A run killed outright never reaches its end, so its files keep what they held.
  - A value that a screen kept after the run reads first, with `--keep` or in a session, is not hidden in that run's
    files.
  - A rewrite that fails leaves its file as it was, and the run says so as a failure to keep its output, with exit
    code 2.
- A check of a field whose value Retest withholds is judged on the real value, in Retest's own process. Its pass or its
  failure still tells the test one fact about the value: `toHaveValue(/^h/)` says whether it starts with h. A test that
  sets out to ask many such questions can learn the value.
- A page whose opener has closed looks like a page of its own, though the browser may still let the two reach each
  other by name. Retest refuses on the side it can see.
- A page that rewrites itself with `document.open()` erases the guard on input. The guard listens again before the
  next input and judges it, and the step says `guardErased`, but a listener the page added before then hears that
  input before the guard can stop it. A secret is refused there.
- On Chromium, a frame of another site that takes the keyboard focus in the moment after the guard's last check can
  receive typed text. The step ends `outcome_unknown` and names the frame.
- A field that becomes a password field only after a look recorded its value keeps that earlier record: Retest cannot
  take back what it has written.
- A password field in a closed shadow root is out of reach: no locator finds it and no look reads it. A picture still
  shows what the browser draws there.
- A password field that turns to text between two looks, in a frame no look has reached yet or one that did not answer
  within half a second, is not noted, and its value is then written down as a plain field's.
- A field counts as taking a password field's place only by a name, an id, a label, a placeholder or a place it shares
  with one. A page that moves the password into a field with none of these lets it into the record.
- A `data-` copy of the field that the page reversed or hashed is not recognised, and a check or a read of it gives it
  as it is.
- A page that copies what was typed into another element, its address or its title, in a form of its own, lets that
  form into the record. Retest finds a secret elsewhere only as it was typed, or as an address encodes it.
- On a phone or a Mac app, a field with no identifier, label or placeholder is remembered by its place alone, so another
  field at that place later has its value withheld too.
- Retest has no list of the public parts of domain names, such as `co.uk`. It counts two hosts as one site when they
  share their last two labels, so it can refuse a secret no page could have read. It never lets one through that a page
  could read.
- Edge can show a password while the field's type stays `password`, on a click or on Alt+F8. On Edge's channels Retest
  counts a password field as one that shows its text, so recordings and screenshots there have gaps.
- A recording starts again 300 ms after the field reads empty, or after the next document has painted, or has rendered
  and a second has passed. The waits held in every measurement, and a measurement is not a proof.
- A document that never renders, as one waiting for a stylesheet that never comes or one whose view transition never ends, keeps a field whose document went
  withheld until a later document renders or the test ends, and a failing test has no failure picture then.
- A password typed only into password fields that stay masked and in place has the page looked at no further: a page
  that copies it into another field shows it in pictures.
- Retest looks for a secret a browser put back only in a field that shows its text, in a document on an origin the
  secret may be typed on, in the document or an open shadow root. A field in a closed shadow root, a frame of another
  origin, a frame of no web address, such as `about:blank`, `srcdoc`, `data:` or `blob:`, text a page draws without a
  field, a secret among other text in the same field, and a secret cut short or reformatted beyond spaces and dashes
  are not looked at.
- A shadow root a page attaches to an element already in place makes no change Retest hears. A field in it is found at
  once in the 2 seconds after a field that held a typed secret was emptied, taken out or changed, and otherwise at the
  next whole walk of the page, at most 2 seconds later: pictures taken until then are kept and can show the secret.
- A field that shows a secret and hides it again between two looks, 40 ms apart, can be in a picture.
- On a phone or a Mac app, a secret typed into a plain field is in the recording and the screenshots by default. Set
  `recording: { nativeWithholding: true }` to withhold them. A secure field keeps its pixels either way.
- A run killed outright can leave a browser's profile or an Electron app's data folder behind; the next launch of a
  browser or an Electron app removes Retest's own folders once that run's process is gone. Chrome also leaves a file
  of its own in the temporary folder, which nothing removes.

To do: name the field by its label or role, fill it with `secret('password')`, and list in `secretOrigins` every origin
the secret belongs on.

### R2 must-check

A test that checked nothing on the page is never a clean pass.

A test with no checks, or whose checks never looked at the page, such as `expect(1).toBe(1)`, passes with a warning.
A forgotten `await`, a second command sent while one runs, and a promise handed to `expect` fail.

A test passes with the warning too when every check of the page it passed did one of two things:

- It passed because nothing matched, as `toBeHidden()`, `toHaveCount(0)` or `.not.toBeVisible()` do, on a locator that
  matched nothing at any point in the test, as a misspelt test id does. A locator matched when a look or an action of
  the test, before the check or after it, found its element or an element inside it, so a banner seen before the click
  that hides it counts.
- It read a page whose main document the test's own route answered, with `page.route()` or `context.route()`.

One check of the page that did neither keeps the test clean. The warning says what Retest saw: each locator that
matched nothing, and each route with the address it answered, with the line of the first check that met it.
`details` lists them, one to a line.

```
Warning: R2 must-check
Every check of the page in this test passed on a locator that matched nothing: getByTestId('eror-banner') matched nothing at any point in this test (checkout.retest.ts:14). A check on a locator that matches nothing passes whatever the app does.
Check the spelling, or first check that it is there.
```

A test's result counts the requests its routes answered in `madeUpResponses`, and the documents among them in
`madeUpDocuments`, so a reader can see a test that replaced what the app serves.

What R2 cannot do:

- A test can replace the app's data or its scripts through routes and still pass clean, in a strict run too: only a
  main document the test's route answered makes a check count for nothing. `madeUpResponses` on the result counts
  those routes' answers, and the network records mark each one `mocked`.
- A check inside a frame whose document a route answered, on the app's own page, counts as proof.
- A check that something is gone, of something no look or action of the test found, gives the warning even when the
  app did show it. Check that it is there before the action that takes it away.

```
Refused: R2 must-check
Line 4 (getByTestId('save').click()) was still running when line 5 (getByTestId('title').fill()) sent the next command to page. Retest sends one command at a time to each app.
Add await on line 4.
```

To do: add an `expect()` on the page for what a person should see, and `await` every action and check.

### R3 no-model-decides

A model never acts on the page and never passes a test.

An AI check's answer can fail a test. A passed AI check is not a check of the page, so a test whose only passed checks
are a model's passes with R2's warning, "Nothing in this test checked the page."

To do: check on the page what the model was asked about, as with `toHaveText()` or `toBeVisible()`.

### R4 unfinished-is-not-a-pass

What Retest could not finish, such as a lost browser or an input that may not have arrived, never reads as a pass.

A step Retest could not finish fails as `outcome_unknown` or `session_lost`, and says how far its input got. Once an
action is handed to Playwright its input is unknown until Playwright answers, so a browser
lost while an action waits, or an action whose time ran out after its input went, gives `outcome_unknown`. An action
still running when the test's body ends makes the test `outcome_unknown`. A test that did not run is `not_run`, never
passed. R4 raises no refusal of its own: it decides how an unfinished step is counted.

To do: read whether the input arrived, run the test again, and look at what stopped it.

### R5 failure-is-final

A failure is never removed from the record and never becomes a pass.

A check the test caught still fails the test, and a later check that passes does not undo it. A test that fails and
then passes on a retry is unsteady, never passed. Its result keeps its first failure, and its events keep every
attempt. A check never repeats an action: one inside `expect.poll()` is refused.

```
Refused: R5 failure-is-final
expect.poll() calls its function again on every look, so the function may only read. getByTestId('save').click() on line 7 would run again each time.
Take the action out of the function, and run it once before expect.poll().
```

To do: let a failure stand, and fix what failed.

### R6 runner-judges

Only Retest's own process decides that a test passed, on a look it took itself.

A check that takes the test's own function as its judge is refused, as `toHaveURL(predicate)` or a predicate for
`page.waitForEvent()` or `page.waitForURL()`. A pass the test's process reports for a check Retest did not judge, or on
a look where the check fails, is refused, and the test ends with `test_error`.

Only Retest decides when a test has ended. Once the test's process says the test ended, Retest takes nothing more for
it: anything the process sends after that is refused, the page hears none of it, and the test ends with `test_error`.

```
Refused: R6 runner-judges
toHaveURL() takes no function. Only Retest's own process judges the page, on an address it read itself.
Pass the address as a string, a RegExp or a URLPattern.
```

To do: pass the value to check, not a function that decides.

### R7 real-input

Clicks and keys come from the browser's own input, on an element a person could reach. On a touch screen a click is a
tap.

R7 names only what Retest itself refuses or stops:

- `force`.
- A key to an element that is hidden or disabled, which Playwright's own press would send.
- `focus()` to an element that is hidden, disabled or covered, or that cannot take the focus.
- Input to a field that does not keep the keyboard focus.
- Text or a key that would have landed in another element or a frame, because the focus moved before it arrived. Retest's
  guard on input stops it before the page hears it.
- A press, a release, a click or a hover that another element takes. The guard stops it before the page hears it. A
  wheel turns only once the mouse has reached the element through the guard; the turn itself goes as it is.
- A value set by script outside the two exceptions below.

A click, a fill or another action whose element stays covered, hidden, disabled, read-only, inert or moving fails as
`not_actionable` with its reason and no rule: Playwright's own wait before the input holds it back, as a person's
browser would. A cover gets R7 only once the guard has stopped a press there.

```
Refused: R7 real-input
click() has no force option: Retest acts only on an element a person could reach.
Wait for the element with expect(), or close what covers it first.
```

R7 has two named exceptions, where a value is set by script and the step says so (`input: 'script'`):

- A date, time, date and time, month, week, range or colour field, as Playwright sets it, since no keyboard route works
  the same in every browser and language. Retest refuses a script on any other field under R7.
- Clearing a file input.

`setInputFiles()` gives files to a file input without a file picker, as Playwright does, and an input hidden behind a
styled upload button takes them too, though a person could not reach it. The browser's own `input` and `change` events
still tell the page.

What R7 cannot do:

- Where no guard on input answers in a document, input there goes with nothing to judge it but Playwright's word. The
  step's event says `unguarded`, and the test's result counts such steps in `unguardedSteps`. A strict run does not stop
  on them.
- It cannot hold against a page that sets out to beat it. On WebKit, a page that opens a window on its own site runs its
  code in that window before Retest's guard there. If, in the same task as `window.open`, it replaces that window's own
  `dispatchEvent`, `addEventListener`, `CustomEvent`, `Event`, `Reflect.apply` or `JSON`, it decides what the guard
  runs on. It can then keep the guard out, and the steps there go unguarded and say so, or rewrite what the guard
  answers, so that a fill whose text it cancelled answers done. It also learns the names the guard answers by, which
  every page of the run shares, so it can answer for the guard in any of them.
- No ordinary app does this by accident. A wrapper of the popup's `addEventListener`, as a small library might write,
  left one working guard. A library that patches `addEventListener`, as zone.js does, or that adds `CustomEvent` where
  it is missing, patches the window it runs in: the opener's, or the popup's own after its guard took the functions it
  needs. This was checked on Linux with a wrapper standing in for such a library; zone.js itself was not run.
- On Chromium and Firefox the same opener code changes nothing: there the guard takes the functions it needs before the
  opener's code goes on.

To do: wait for the element a person would use, or close what covers it.

### R8 nothing-unasked

A dialog, a file picker or a window nobody waited for never goes by unseen.

A dialog or a file picker the page opens during an action fails that action. One the page opens after the test's last
action fails the test.

A window the page opens is kept only when a click, a tap or a key that Retest sent to that page came in the five
seconds before it, one window for each. Any other window is closed, written to the browser's log, and a wait for it
fails. A kept window that nothing waited for stays open beside its page until the test ends, and the browser's log
names it too. This is Retest's own rule, the same on every engine, since a browser driven by Playwright lets every window
through. A window an Electron app opens by itself is ordinary, and is kept.

```
Refused: R8 nothing-unasked
The page opened an alert dialog that says "Card declined" while Retest tried to click getByTestId('pay'). Retest dismissed it.
To answer it, wrap the action in page.dialog().
```

What R8 cannot do: a window Retest closes has already asked the server for its first page once.

To do: if the dialog, picker or window belongs there, wait for it with `page.dialog()`, `page.fileChooser()`,
`page.popup()` or `page.waitForEvent()`.

### R9 whole-text

Names and text match whole and case-sensitive unless the test says otherwise.

`getByText('Saved')` finds "Saved" and never "Not saved". Playwright's text engine and its text pseudo-classes, such as
`:has-text()`, match part of a text and ignore case, so they are refused.

```
Refused: R9 whole-text
locator() takes a CSS or XPath selector, received "li:has-text(\"Milk\")". :has-text is Playwright's own, not CSS, which matches part of a text and ignores case, and Retest does not take it.
Use getByText() or filter({ hasText }) instead, which match whole text. Raw Playwright access has :has-text: give the test { raw: true } and call page.raw().
```

A test file run with `retest run --playwright` matches text by Playwright's rules instead: any part, in any case,
unless the test says `exact: true`.

To do: name the whole text, or pass a `RegExp` to match a part.

## Raw Playwright access

A test that asks for Playwright's own page with `{ raw: true }` gives up part of the rules. Its result carries
`rawAccess`, with what it loses: `{ "loses": ["R7", "R8", "calls", "secrets"] }`.

- R7: from the moment the test calls `page.raw()`, the guard on input lets the test's own typing through Playwright.
- R8: the dialogs, windows and file pickers the test takes itself are not held to R8.
- `calls`: Retest records what the page did, not each call the test made through Playwright.
- `secrets`: no secret is typed. `secret()`, an inbox message's code and its link fail with R1.

Every report shows such a test's pass as "passed with raw access", marked `~`, counted apart from clean passes.

## Strict runs

A strict run counts only clean proof. Turn it on with `--strict`, or with `strict: true` in the config or in `runFiles`.

- A test that passed with a rule's warning stops the run with exit code 2.
- A test that asks for raw access does not run.
- An advisory AI check's warning never stops a run.
- A step no guard on input judged is counted in its test's `unguardedSteps` and does not stop a run.

## What a driver does not enforce

A driver that cannot hold part of R7 or R8 says so. Each app's session in `result.json` then carries `notEnforced`, a
list of the parts left out, and the reports print a line for each, such as
`not enforced phone=pixel R8 nothing-unasked: Retest does not fail an action on an alert nobody waited for.`

```json
{ "notEnforced": [{ "rule": "R8", "part": "dialog", "capability": "alerts" }] }
```

| Driver | Not enforced |
| --- | --- |
| The Playwright driver on Chromium, Firefox and WebKit | Nothing |
| The Playwright driver on an Electron app | Nothing. A window the app opens by itself is not R8's |
| The iOS simulator and macOS app drivers | Nothing |
| agent-device on Android and iOS | R8 `dialog`: it does not answer the system's alerts yet |

`part` is one of `dialog`, `file-picker`, `window` and `key`.
