<!--
Gate C (lane C4): each rule's named test, which passes on Chromium, Firefox and WebKit on the Playwright driver.
The suite is tests/integration/rules.test.ts; firefox-rules.test.ts and webkit-rules.test.ts run it on those engines.
Each case reaches the part of Retest that holds its rule, so it fails if that part breaks.

| Rule | Test file | Test name |
| --- | --- | --- |
| R1 | rules.test.ts | R1: a secret is never typed on an origin it may not go to, and the refusal names the rule |
| R1 | rules.test.ts | R1: a secret typed on its own origin and shown on the page is in no file the run wrote, a failed check included |
| R1 | rules.test.ts | R1: the browser lives only in Retest's process, never in the test's |
| R2 | rules.test.ts | R2: a pass the test file reports from its own check, which the runner never judged, carries R2's warning |
| R3 | rules.test.ts | R3: a test whose only passed check is a model's passes with R2's warning, never as proof |
| R4 | rules.test.ts | R4: a click whose browser is killed while the click is with the page is no pass: its outcome is unknown |
| R4 | runner-lifecycle.test.ts (unit) | lost during an action that does not answer in time: its outcome is unknown, reported once |
| R4 | runner-end-of-body.test.ts (unit) | an action still with the page when the process says the test passed fails it as outcome_unknown |
| R5 | rules.test.ts | R5: a failed check the test caught still fails the test |
| R6 | rules.test.ts | R6: a pass the test's process sends itself, on a look where the element was hidden, is refused by the runner |
| R6 | rules.test.ts | R6: toHaveURL() with a function is refused, since only the runner judges the page |
| R6 | rules.test.ts | R6: a click the test's process sends after it said the test had ended is refused, and the test fails |
| R6 | runner-end-of-body.test.ts (unit) | a command the process sends after it said the test passed fails the test under R6, and the page hears nothing of it |
| R7 | rules.test.ts | R7: force is refused by name, and the page hears no click |
| R7 | runner-before-action.test.ts | R7: a key on a hidden element is refused, and the page hears no key |
| R7 | runner-before-action.test.ts | R7: a key the driver is handed for a field that is not enabled, as one the page disabled after the look, is refused as it goes |
| R8 | rules.test.ts | R8: an alert nobody waited for fails the click that opened it |
| R8 | runner-before-action.test.ts | R8: a file picker the page opens on a timer after the last click fails the test |
| R9 | rules.test.ts | R9: a name that is only part of an element's, in another case, finds nothing and clicks nothing |

A native secret reaches only the named app: tests/unit/runner-native-secrets.test.ts, "a secret is refused, before its
value is read, for an app whose bundle id secretOrigins does not name", for the iOS simulator and macOS drivers.
-->

# Trust rules

Retest holds every test to nine rules. Each one stops a test from going green while the app is broken, or a secret
from leaving the run. This page names each rule, says what it guards against, and shows what Retest says when it
refuses something.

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

A secret's value never reaches the test's code, a log, a report or a picture Retest writes.

The test names a secret with `secret('password')` and never holds its value. Retest types it, and writes
`{{password}}` in its place everywhere. A secret is typed only on the origins it may go to: those of the apps' base URLs,
and any `secretOrigins` lists for it.

```
Refused: R1 secret-stays-out
Retest did not type the secret "password": the page is on http://localhost:3000, and it may be typed only on http://127.0.0.1:3000.
Add the origin to secretOrigins if it belongs there.
```

A screenshot check while a typed secret may still show on screen is refused under R1 too, and no picture is kept.

A read never gives the test the value of a password field, nor what a field Retest typed a secret into holds, whatever
the page made of the secret: `inputValue()` and the other reads of such a field are refused under R1. A check of such a
field's value, as `toHaveValue()`, judges the real value. Retest never writes down the value of a password field, or of
a secure text field of a phone or Mac app, whatever it holds, even nothing: the record says the value is withheld. A
field Retest typed a secret into is written down only when it is empty or holds only `{{name}}` placeholders.

On the Playwright driver Retest also leaves out what such a field gives away beside its value. Each of these is left
out of every record and every answer to the test:

- The attributes that hold a field's value: `value`, `aria-valuetext` and `aria-valuenow`, always.
- Any other attribute, a `data-` attribute among them, the class attribute, a style property or the id, when it holds
  the field's value: at least four letters or digits, compared in any case. Any other `data-` attribute, such as
  `data-state="invalid"`, is read as usual.
- The text of an editable element or a textarea Retest typed a secret into, and of anything inside one. Where such a
  field is part of an element's text, the record writes `[withheld]` in its place, and a check's message says what
  `[withheld]` stands for. The check still judges the text as it is.

A check of a fact Retest left out fails and says why, never with the value. When the fact holds the field's value, the
message says so: a PIN `1234` typed into a field with `maxlength="1234"` gives "Retest does not read the attribute
"maxlength" of a field it typed a secret into: it holds what the field holds, which Retest never writes down (R1)." A
read of such a fact is refused under R1.

Which fields Retest counts as password fields:

- On the Playwright driver, a field whose type is `password`, now or at any earlier look of its document. Before each
  look, every frame of the page notes its password fields, and those in every open shadow root. A new field that takes
  a password field's place counts too, as when a "show password" button swaps in a text field. It takes the place when
  it shares the password field's name, id, label, `aria-label` or placeholder, or when it is the same field of the same
  parent as one that left the page. In doubt, Retest counts it.
- On a phone or a Mac app, a secure text field, now or at any earlier look of the session. A field with the same
  identifier as one counts too, when the platform gives an identifier Retest can check, and so does a field with the
  same label, placeholder and place. So a toggle that keeps the field, as WebDriverAgent and agent-device show it, and
  one that puts a new field where it was, as a Mac app may, are both covered.
- On Retest's own drivers, a field whose type is `password`, now or at an earlier look, in the document the look reads
  and in its open shadow roots.

Retest also refuses a secret where a document a made-up response served can read the field, such as a page a route
answered. `details.check` is then `made-up-reader`, `details.reader` says which document, and `details.address` is its
address. `reader` is one of these:

| `reader` | The document that can read the field |
| --- | --- |
| `field` | The field's own document |
| `frame` | A frame of the page, of the field's site |
| `opener` | A page along the chain of pages that opened this one |
| `popup` | A page this one opened |
| `by-name` | Another page opened from the same pages, which can reach this one by name |
| `served-before` | A page at an address a route served earlier in this test, which the browser can show again from its cache |
| `untold` | A document Retest saw no answer for, so it cannot tell whether a made-up response served it |
| `service-worker` | A document a service worker answered, in a test with a route, which may have filled the worker's cache |
| `created` | A `blob:` or `data:` document a script made, in a test with a route: Retest cannot tell which document wrote it |
| `site-worker` | A service worker of the field's site, in a test with a route, on Chromium: it may serve a page a route put in its cache into the field's windows |

A document counts when it is of the field's site, not only of its origin. Two pages of sibling hosts, such as
`app.example` and `login.app.example`, can read each other once both set `document.domain`. So a real page with a
made-up frame of a sibling host is refused. An address by IP is a site of its own.

The check is asked twice: before the first key, and again at the moment of typing. From that moment, until the test
ends, no route serves a made-up document of the field's site to that page. This also holds for the pages it opened
and the pages that opened it. The request fails, and the test fails under R1:

```
Refused: R1 secret-stays-out
context.route('**/help') made up http://127.0.0.1:3000/help, after {{password}} was typed into a page whose fields a document there could read. Retest did not serve it, so the page saw a network error.
Make up http://127.0.0.1:3000/help in a test that types no secret on its site.
```

`details.check` is then `made-up-after-secret`. A route that answers with a script, data or a picture is served as
before: only a document counts.

What R1 cannot do:

- It cannot stop an app from showing a password on screen, where a picture holds it.
- A field that becomes a password field only after a look recorded its value as a plain field keeps that earlier record:
  Retest cannot take back an event it has written.
- A password field in a closed shadow root is out of Retest's reach: no locator finds it and no look reads it. A picture
  still shows what the browser draws there.
- A password field that turns to text between two looks, in a frame no look has reached yet, or in a frame that did
  not answer within half a second, is not noted. Its value is then written down as a plain field's.
- A new field counts as a password field only by a name, an id, a label, a placeholder or a place it shares with one. A
  page that moves the password into a field with none of these lets it into the record.
- A `data-` copy of the field that the page changed in a way other than spaces, punctuation or case, such as reversed
  or hashed, is not recognised. A check or a read of it gives it as it is.
- A page that copies what was typed into another element, its address or its title, in a form of its own, lets that
  form into the record. Retest withholds only the field's own facts and text, and finds a secret anywhere else only as
  it was typed, or encoded as an address encodes it.
- Retest's own drivers note no other frame before a look and no field that takes a password field's place. They do
  not mark a field Retest typed a secret into, and they write its value and text with each secret replaced by
  `{{name}}`. A form of the secret the page made, such as one with spaces added, is written as it is.
- A phone or Mac app field with no identifier, label or placeholder is remembered by its place alone. Another field at
  that place later in the session has its value withheld too.
- It cannot stop test code that sets out to read a secret through a page the test controls.
- A real page that runs a script a made-up response served is not refused.
- A page whose opener has closed looks like a page of its own, though the browser may still let the two reach each
  other by name. Retest refuses on the side it can see.
- Once a secret is typed into a page, no route serves a made-up page of that site to it, or to a page linked to it,
  until the test ends. This holds even after the page has opened another document. So a test that signs in with a
  secret and then makes up a page of the same site fails under R1. Make up that page in a test that types no secret on
  its site.
- In a test with any route, Retest cannot tell where two kinds of page came from: a page a service worker answered,
  since a route may have filled the worker's cache, and a `blob:` or `data:` page a script made, since the browser does
  not say which page made it. It counts both as made up. So an app that builds its frames from `blob:` addresses gets
  its secret refused in a test with a route. Give the target `serviceWorkers: 'block'`, or type the secret in a test
  with no route.
- The same holds after the secret is typed, on the Playwright driver. A route's answer that a browser could show as a
  page, to a service worker's own request of the field's site, is not served while the field's page is open. A page a
  service worker answers into the field's page, or a page linked to it, fails the test under R1 and names the worker:
  "A service worker answered … after {{password}} was typed into a page whose fields a document there could read." By
  then the page has arrived, and nothing can stop it from reading the field. On Chromium a worker's cache that a route
  filled earlier serves such a page; on Firefox and WebKit a route never reaches a worker's own requests. Give the
  target `serviceWorkers: 'block'` to keep this from happening.
- So on Chromium the secret is refused at the fill, before any key, while a service worker of the field's site is
  registered in a test with a route: "this test makes up responses, and the field's site has a service worker at ….
  A route may have filled its cache, so Retest cannot tell what it will serve into the field's windows." A test with no
  route types it, and so does a target with `serviceWorkers: 'block'`. A worker of another site does not count. Firefox
  and WebKit name no workers, and a route never reaches theirs, so they keep the check after the secret.
- Retest has no list of the public parts of domain names, such as `co.uk`. It counts two hosts as one site when they
  share their last two labels, so `a.example.co.uk` and `b.other.co.uk` count as one. This can refuse a secret that no
  page could have read. It never lets one through that a page could read.
- Edge draws its own button in a password field that shows what was typed, on a click or on Alt+F8. The field's type
  stays `password`, so Retest cannot see the change. On Edge's channels Retest counts a password field as one that
  shows its text. It keeps no picture of the field while the secret is in it, so recordings and screenshots there have
  gaps. In Chromium, Firefox and WebKit a password field's pictures are kept.
- A run killed outright can leave a browser's profile behind for a moment. The next launch removes Retest's own
  folders. Chrome also leaves a file of its own in the temporary folder, which nothing removes.

To do: name the field by its label or role, fill it with `secret('password')`, and list in `secretOrigins` every origin
the secret belongs on.

### R2 must-check

A test that checked nothing on the page is never a clean pass.

A test with no checks, or whose checks never looked at the page, such as `expect(1).toBe(1)`, passes with a warning.
A forgotten `await`, a second command sent while one runs, and a promise handed to `expect` fail.

A check that passed because nothing matched, as `toBeHidden()` on an element that is not there or `toHaveCount(0)`,
did look at the page, so it carries no R2 warning. Rehearsal does not take such a check alone as proof of a flow.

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

A step Retest could not finish fails as `outcome_unknown` or `session_lost`, and says how far its input got. A test
that did not run is `not_run`, never passed. R4 raises no refusal of its own: it decides how an unfinished step is
counted.

To do: read whether the input arrived, run the test again, and look at what stopped it.

### R5 failure-is-final

Nothing in a run turns a failure into a pass.

Not a rerun, not a later check that passes, not a `catch` in the test, and not an action repeated inside a check. A
check the test caught still fails the test.

```
Refused: R5 failure-is-final
expect.poll() calls its function again on every look, so the function may only read. getByTestId('save').click() on line 7 would run again each time.
Take the action out of the function, and run it once before expect.poll().
```

To do: let a failure stand, and fix what failed.

### R6 runner-judges

Only Retest's own process decides that a test passed, on a look it took itself.

A check that takes the test's own function as its judge is refused, as `toHaveURL(predicate)` or a predicate for
`page.waitForEvent()` or `page.waitForURL()`. A pass the test's process sends for a check of the page that Retest did
not judge, or on a look where the check fails, is refused too, and the test ends with `test_error`.

Only Retest decides when a test has ended. Once the test's process says the test ended, Retest takes nothing more for
it. A command, a check or anything else the process sends after that is refused, and the test ends with `test_error`.

```
Refused: R6 runner-judges
toHaveURL() takes no function. Only Retest's own process judges the page, on an address it read itself.
Pass the address as a string, a RegExp or a URLPattern.
```

To do: pass the value to check, not a function that decides.

### R7 real-input

Clicks and keys come from the browser's own input, on an element a person could reach. On a touch screen a click is a
tap.

R7 names what Retest itself refuses or stops:

- `force`.
- A key to an element that is hidden or disabled. Playwright's own press would send it.
- `focus()` to an element that is hidden, disabled or covered, or that cannot take the focus.
- Input to a field that does not keep the keyboard focus.
- Text or a key that would have landed in another element, or in a frame, because the keyboard focus moved before it
  arrived. Retest's guard stops it before the page hears it.
- A press, a release, a click, a hover or a wheel that another element takes. Retest's guard stops it before the page
  hears it.
- A value set by script outside the two exceptions below.

A click, a fill or another action whose element stays covered, hidden, disabled, read-only or moving fails as
`not_actionable` with its reason and no rule. The wait before the input holds it back, as a person's browser would. A
cover gets R7 only once the guard has stopped a press there.

```
Refused: R7 real-input
click() has no force option: Retest acts only on an element a person could reach.
Wait for the element with expect(), or close what covers it first.
```

R7 has two named exceptions, where a value is set by script and the step says so (`input: 'script'`):

- A date, time, date and time, month, week, range or colour field, as Playwright sets it, since no keyboard route works
  the same in every browser and language. The driver names the field's type, and Retest refuses a script on any other
  field under R7.
- Clearing a file input.

To do: wait for the element a person would use, or close what covers it.

### R8 nothing-unasked

A dialog, a file picker or a window nobody waited for never goes by unseen.

A dialog or a file picker the page opens during an action, or after the test's last action, fails it. A window the
page opens with no click is blocked, as a person's browser blocks it, and a wait for it fails.

```
Refused: R8 nothing-unasked
The page opened an alert dialog that says "Card declined" while Retest tried to click getByTestId('pay'). Retest dismissed it.
To answer it, wrap the action in page.dialog().
```

To do: if the dialog or picker belongs there, wait for it with `page.dialog()`, `page.fileChooser()` or
`page.waitForEvent()`.

### R9 whole-text

Names and text match whole and case-sensitive unless the test says otherwise.

`getByText('Saved')` finds "Saved" and never "Not saved". Playwright's text engine and its text pseudo-classes, such as
`:has-text()`, match part of a text and ignore case, so they are refused.

```
Refused: R9 whole-text
locator() takes a CSS or XPath selector, received "li:has-text(\"Milk\")". :has-text is Playwright's own, not CSS, which matches part of a text and ignores case, and Retest does not take it.
Use getByText() or filter({ hasText }) instead, which match whole text. Raw Playwright access has :has-text: give the test { raw: true } and call page.raw().
```

To do: name the whole text, or pass a `RegExp` to match a part.

## Raw Playwright access

A test that asks for Playwright's own page with `{ raw: true }` gives up part of the rules. Its result carries
`rawAccess`, with what it loses: `{ "loses": ["R7", "R8", "calls", "secrets"] }`.

- R7: from the moment the test calls `page.raw()`, the guard on input lets the test's own typing through Playwright.
- R8: the dialogs, windows and file pickers the test takes itself are not held to R8.
- `calls`: Retest records what the page did, not each call the test made through Playwright.
- `secrets`: no secret is typed. `secret()`, an inbox message's code and its link fail with R1.

## Strict runs

A strict run counts only clean proof. Turn it on with `--strict`, or with `strict: true` in the config or in `runFiles`.

- A test that passed with a rule's warning stops the run with exit code 2.
- A test that asks for raw access does not run.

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
| Retest's own Chromium driver | Nothing |
| Retest's own Firefox and WebKit drivers | R8 `window`: neither blocks a window the page opens with no click |
| Retest's own driver on an Electron app | Nothing. A window the app opens by itself is not R8's |
| The iOS simulator and macOS app drivers | Nothing |
| agent-device on Android and iOS | R8 `dialog`: it does not answer the system's alerts yet |

`part` is one of `dialog`, `file-picker`, `window` and `key`.
