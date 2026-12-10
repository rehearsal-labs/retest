# Score a page or a suite

After this page you can grade how testable a page is, grade how honest a suite's tests are and how testable the pages they end on are, read each part of the score, and work through its fix list.

`retest score <url>` opens one page in a headless browser and grades it from 0 to 100. It needs no config and no tests, and it reads no `retest.config.ts`, so it works in any folder.

```sh
npx retest score http://localhost:3000/tasks
```

```text
retest score: 71 / 100 for http://localhost:3000/tasks

  Named controls  23/35  4 of 6 controls named (1 by test id)
  Unique names    8/25   1 of 3 named controls unique
  Layout          20/20  4 of 4 checks clean
  Runtime errors  20/20  0 uncaught errors, 0 console errors, 0 answers with a 5xx status

Fix next:
  1. (+17 pts) 2 buttons are named "Delete", under heading "Milk" and under heading "Eggs". Give each a name of its own, such as an aria-label that names its item.
  2. (+12 pts) 2 buttons have no name: <button class="icon edit"> and <button class="icon trash">. Give each a name people can read or hear: its text, a label or an aria-label. A data-testid only helps a test find them.
```

The card names the address Retest scored, after any redirect.

## Score a suite

`retest score [files...]` runs `retest verify` on the test files, then grades the suite from 0 to 100. It takes the files, config and selection `retest run` takes, such as `--playwright`, `--base-url`, `--browser` and `--grep`. Give it an address or files, not both.

```sh
npx retest score tests/
```

```text
retest score: 86 / 100 (test honesty 51/60, app testability 35/40)

Test honesty
  Strict tests    25/25  3 of 3 tests strict
  Mutants killed  26/35  3 of 4 mutants killed

App testability (2 pages)
  Named controls  9/14   4 of 6 controls named
  Unique names    10/10  4 of 4 named controls unique
  Layout          8/8    8 of 8 checks clean
  Runtime errors  8/8    0 uncaught errors, 0 console errors, 0 answers with a 5xx status

Fix next:
  1. (+9 pts) tests/notes.retest.ts:17: The test still passes when POST /notes/api/inbox answers 500. Check what the server kept, such as the record after a reload.
  2. (+5 pts) http://localhost:3000/notes/tools: 2 buttons have no name: <button type="button" class="icon undo"> and <button type="button" class="icon redo">. Give each a name people can read or hear: its text, a label or an aria-label. A data-testid only helps a test find them.
```

Test honesty comes from verify. App testability is graded on the page each passing test ends on, as the test left it, with what the page threw, logged and got a 5xx answer for while the test ran. An answer the test's own route gave is not counted. Each page is graded once for each origin and path, and each part is the average over those pages.

Test honesty counts tests on every target. App testability is graded on browser pages and Electron windows only, the pages whose controls Retest reads: a passing test that ends on a phone or a Mac app adds no page. When no page could be graded, the honesty parts alone make the score, strict tests out of 42 and mutants killed out of 58, and the card says in one line that app testability was not graded. A suite score is not yet checked on Electron, phones or Mac apps.

## What each part measures

Retest opens the page, waits for its `load` event, then up to 2 seconds for the network to go quiet, and reads the page as it stands then. A page that answers with a status of 400 or more is not graded, nor a document with no body or with no text and no control in it: `retest score` stops with exit 2.

A control is an element the page shows with the role `button`, `link`, `textbox`, `searchbox`, `combobox`, `checkbox`, `radio`, `switch`, `tab` or `menuitem`, as Playwright's accessibility snapshot gives it, the one `retest session look` reads. These are not counted: a frame's document, an element you can click that has none of these roles, an element a container with hidden overflow cuts off whole (a closed drawer or a collapsed panel), an element in a fixed panel that lies wholly outside the viewport, and an element that takes no pointer events (`pointer-events: none`), which Playwright gives no reference to read it by.

- **Named controls** counts the controls a test can find by name: those with an accessible name, or with a `data-testid` (when any are named only by `data-testid`, the card notes how many in parentheses). An icon button with no label is the usual miss.
- **Unique names** counts the named controls whose role and name no other control on the page has. Two buttons named "Delete" make `getByRole('button', { name: 'Delete' })` match twice.
- **Layout** runs four of Retest's checks: the page does not scroll sideways (`toScrollHorizontally`), no control ends past the right edge (`toOverflowViewport`), no container cuts off a control's words (`toHaveClippedText`), and no image is broken or has no address (`toBeLoaded`). It measures the first 50 controls of each role and the first 50 images. A lazy image off screen and a hidden image are not counted as broken.
- **Strict tests** counts the tests that passed cleanly, with no rule's warning, `stale_check` included, and no `{ raw: true }`, over every test verify reported. A failed or errored test loses its share too, and the card adds how many failed.
- **Mutants killed** counts the mutants verify killed, over the mutants that acted: killed or survived, scaled by the share of tests that did not fail their baseline run so failing suites cannot keep a high kill rate. A mutant that was not applicable, or that ended in an error, is no part of it. One that ended in an error gets a fix line of no points. When no mutant acted, the part is 0 and says nothing could be proven.
- **Runtime errors** listens while the page loads, or while the test runs: an error the page's code threw or a rejected promise nobody handled, an error the page's code wrote to the console, and an answer with a status of 500 or more. A line the browser writes itself, such as a resource that failed to load, is not a console error.

## The formula

| Part | Page | Suite | Share that earns the points |
| --- | --- | --- | --- |
| Strict tests | | 25 | tests that passed with no warning, no `stale_check` and no `{ raw: true }`, over tests |
| Mutants killed | | 35 | killed mutants over killed and survived mutants, times tests that did not fail baseline over tests |
| Named controls | 35 | 14 | controls with a name or a `data-testid`, over all controls |
| Unique names | 25 | 10 | named controls whose role and name are unique on the page, over named controls |
| Layout | 20 | 8 | the four layout checks that are clean, over 4 |
| Runtime errors | 20 | 8 | the three runtime checks that are clean (no uncaught error, no console error, no 5xx answer), over 3 |

A suite's four app parts are a page's points times 0.4, with each page's share averaged. With no page graded, strict tests are worth 42 and mutants killed 58. Each part is its points times its share, rounded to a whole number. The score is the sum of the parts, so the card adds up. A part with nothing to count, such as a page with no controls, keeps all its points and says `0 controls`.

## Read "Fix next"

Every point a part lost is on one line of "Fix next". A part with several problems shares its lost points between them by their size: 2 unnamed buttons and 1 unnamed link share Named controls' lost points two to one. The lines are ranked by points. A page's card shows the five with the most, and a suite's card shows them all.

Each line in a suite's card names the page, or a test by its file and line, what Retest counted, and what to change. A page's card leaves the address in the header and shows what Retest counted and what to change (while `--json` keeps `where` on every fix). A suite's card heads its parts with test honesty, out of 60, and app testability, out of 40, or with test honesty alone when no page was graded. A line about unnamed controls shows the start of the tag of up to three of them, with its `id`, `class`, `type` and `name`. A line about a shared name says where each control is, when the page gives it a landmark or a heading. Fix the first line, score the page again, and repeat. `--agent` prints that next step at the end of the card.

## Options and exit codes

- `--browser <name|path>`: `chromium` (the default), `firefox`, `webkit`, or the path of a Chromium, as `retest run --browser` takes it. With test files it means what it means for `retest run`.
- `--min-score <n>`: exit 1 when the score is below `n`, from 0 to 100. The card then ends with a line such as `87 is below --min-score 90.` Use it as a gate in CI.
- `--json`: print the result as one JSON document: `mode`, `score`, `parts` (each with `id`, `points`, `max` and `facts`), `pages`, `fixes` (each with `points`, `where` and `what`) and `exitCode`.
- `--agent`: print the card for a coding agent, ending with the next step.

Exit `0` once the page is graded, `1` when the score is below `--min-score`, `2` for a wrong command line, a page that did not open, answered 400 or more or had nothing to grade, and `130` when interrupted. With test files, exit `2` also when the run failed, such as a config that did not load, or a page a test ended on could not be graded.

An address keeps its origin and path: its user name, password, query and any segment of its path that looks like a token are cut, each to `…`. Console and error lines, control names and tags print as the page wrote them, with each address in them cut the same way. An error or console line keeps its first line, up to 200 characters.
