# Score a page

After this page you can grade how testable a page is, read each part of the score, and work through its fix list.

`retest score <url>` opens one page in a headless browser and grades it from 0 to 100. It needs no config and no tests, and it reads no `retest.config.ts`, so it works in any folder. Scoring a test suite is planned; today `retest score` takes the address of one page.

```sh
npx retest score http://localhost:3000/tasks
```

```text
retest score: 71 / 100 for http://localhost:3000/tasks

  Named controls  23/35  4 of 6 controls named
  Unique names    8/25   1 of 3 named controls unique
  Layout          20/20  4 of 4 checks clean
  Runtime errors  20/20  0 uncaught errors, 0 console errors, 0 answers with a 5xx status

Fix next:
  1. (+17 pts) http://localhost:3000/tasks: 2 buttons are named "Delete", under heading "Milk" and under heading "Eggs". Give each a name of its own, such as an aria-label that names its item.
  2. (+12 pts) http://localhost:3000/tasks: 2 buttons have no name: <button class="icon edit"> and <button class="icon trash">. Add an aria-label, a label or a data-testid.
```

The card names the address Retest scored, after any redirect.

## What each part measures

Retest opens the page, waits for its `load` event, then up to 2 seconds for the network to go quiet, and reads the page as it stands then. A page that answers with a status of 400 or more is not graded: `retest score` stops with exit 2.

A control is an element the page shows with the role `button`, `link`, `textbox`, `combobox`, `checkbox`, `radio`, `switch`, `tab` or `menuitem`, as Playwright's accessibility snapshot gives it, the one `retest session look` reads. These are not counted: a frame's document, an element you can click that has none of these roles, an element a container with hidden overflow cuts off whole (a closed drawer or a collapsed panel), and an element that takes no pointer events (`pointer-events: none`), which Playwright gives no reference to read it by.

- **Named controls** counts the controls a test can find by name: those with an accessible name, or with a `data-testid`. An icon button with no label is the usual miss.
- **Unique names** counts the named controls whose role and name no other control on the page has. Two buttons named "Delete" make `getByRole('button', { name: 'Delete' })` match twice.
- **Layout** runs four of Retest's checks: the page does not scroll sideways (`toScrollHorizontally`), no control ends past the right edge (`toOverflowViewport`), no container cuts off a control's words (`toHaveClippedText`), and no image is broken or has no address (`toBeLoaded`). It measures the first 50 controls of each role and the first 50 images. A lazy image off screen and a hidden image are not counted as broken.
- **Runtime errors** listens while the page loads: an error the page's code threw or a rejected promise nobody handled, an error the page's code wrote to the console, and an answer with a status of 500 or more. A line the browser writes itself, such as a resource that failed to load, is not a console error.

## The formula

| Part | Points | Share that earns the points |
| --- | --- | --- |
| Named controls | 35 | controls with a name or a `data-testid`, over all controls |
| Unique names | 25 | named controls whose role and name are unique on the page, over named controls |
| Layout | 20 | the four layout checks that are clean, over 4 |
| Runtime errors | 20 | the three runtime checks that are clean (no uncaught error, no console error, no 5xx answer), over 3 |

Each part is its points times its share, rounded to a whole number. The score is the sum of the parts, so the card adds up. A part with nothing to count, such as a page with no controls, keeps all its points and says `0 controls`.

## Read "Fix next"

Every point a part lost is on one line of "Fix next". A part with several problems shares its lost points between them by their size: 2 unnamed buttons and 1 unnamed link share Named controls' lost points two to one. The lines are ranked by points, and the card shows the five with the most.

Each line names the page, what Retest counted, and what to change. A line about unnamed controls shows the start of the tag of up to three of them, with its `id`, `class`, `type` and `name`. A line about a shared name says where each control is, when the page gives it a landmark or a heading. Fix the first line, score the page again, and repeat. `--agent` prints that next step at the end of the card.

## Options and exit codes

- `--browser <name|path>`: `chromium` (the default), `firefox`, `webkit`, or the path of a Chromium, as `retest run --browser` takes it.
- `--min-score <n>`: exit 1 when the score is below `n`, from 0 to 100. Use it as a gate in CI.
- `--json`: print the result as one JSON document: `mode`, `score`, `parts` (each with `id`, `points`, `max` and `facts`), `pages`, `fixes` (each with `points`, `where` and `what`) and `exitCode`.
- `--agent`: print the card for a coding agent, ending with the next step.

Exit `0` once the page is graded, `1` when the score is below `--min-score`, `2` for a wrong command line, a page that did not open or a page that answered 400 or more, and `130` when interrupted.

An address keeps its origin and path: its user name, password, query and any segment of its path that looks like a token are cut, each to `…`. Console and error lines, control names and tags print as the page wrote them, with each address in them cut the same way. An error or console line keeps its first line, up to 200 characters.
