# What Retest sees

Retest sees what passes between your tests and the browser it holds. This page lists what that covers, what it does not, and what a run under Retest does differently.

## Where Retest sits

Playwright can run tests against a browser server instead of launching browsers in each worker. Retest uses this. It starts Playwright's own browser server from your project's `@playwright/test`, starts its own relay in front of it, and points Playwright's runner at the relay. Every call a test makes to the browser, and everything the browser sends back, goes through the relay.

Retest also adds a small reporter of its own to the run. The reporter tells the relay when each test and its own code start and end, and how each `expect()` ended. That is how Retest knows which test each call belongs to, and how it learns about checks that never reach the browser.

Your tests, config and Playwright version stay as they are. Apart from the two breaks, in the runs that apply them, Retest changes nothing in the browser. It may ask the page a check of the test a second time, which changes nothing on the page.

## What it sees

For each test, Retest records:

- **Actions** include clicks, fills, checks, selections and taps. Retest can skip a locator's `press()` or `type()`. It can also skip `page.keyboard.press()`, `page.keyboard.type()` and `page.keyboard.insertText()`. The report gives the action and location without the key or text.
- **Page checks**: each `expect()` on a locator or a page that the browser decides, such as `toHaveText()` or `toBeVisible()`, with its line and whether it passed.
- **Selector waits** include successful `page.waitForSelector()` and `locator.waitFor()` calls. Retest excludes the strict attached handle lookup that Playwright also uses to resolve locators internally. A failed wait does not count as a failed assertion.
- **Value checks**: each `expect()` on a plain value, such as `expect(total).toBe(47)`, from Retest's reporter.
- **Reads**: calls that read the page and decide nothing, such as `isVisible()`, `textContent()`, `innerText()`, `getAttribute()`, `inputValue()` and `count()`.
- **Requests** the page sends: the method, the address without its query, the status, and who answered it, the app or the test's own route.

From these records come [the rules](rules.md) and [the breaks](breaks.md). No model reads them.

## What it cannot see

Retest sees only the browser it holds and the requests that browser sends. It cannot see:

- **A test with its own browser.** A test that launches a browser itself, such as with `chromium.launch()`, or that sets its own `connectOptions`, does not go through Retest. Retest sees none of its actions or requests, so it has nothing to break and such a test is never a real pass.
- **Requests the test sends itself.** The `request` fixture and `route.fetch()` send requests that do not come from the page. Retest does not see them, does not judge them and never breaks them.

Retest redacts save addresses and selectors in its own results. Playwright still prints the original test names, errors and attachments. Keep private data out of test names and secure the original reports.

## What it sees and does not break

- **Requests to another host.** Retest records them, but only requests to the host the page came from, on any port, count as the app's own. A save that a page on `www.example.com` sends to `api.example.com` is never broken, and a check that passed before it was answered is not found.
- **Earlier saves and actions.** Retest breaks only the last save and the last action before the test's last check. A weak check earlier in the test is not found.
- **Fixtures and hooks.** Their checks do not count as checks in the test body. Retest excludes their actions from break selection, so a sign-in before each test is not mistaken for something the test proves.
- **An action the app does not need.** When a page searches while the test types, a click on its search button changes nothing. The test passes without the click, and Retest says it proves nothing, also when its checks are good. Remove the click.
- **The app's server.** Retest answers the failed save inside the browser, so the save never reaches the app's server. A break shows how the page and the test handle a failed save, not how the server fails.

## What runs differently under Retest

- **Paths of downloads and videos.** While Playwright is connected to a browser server, `download.path()` and `video.path()` do not work. Use `saveAs()` instead, which works.
- **Retries.** Every run gets `--retries=0`, so the retries your config sets do not apply, and a test that passes only on such a retry is failed under Retest. Retries set inside a test file with `test.describe.configure()` still apply, and a break is then applied on every attempt.
- **Several runs.** Retest repeats affected files unchanged for comparison, then tries one break per Playwright run. By default these runs are sequential. The app must be safe to test repeatedly. A test that creates a record with a fixed name may fail in the second run because the record is already there.
- **The last check asked again.** Retest never holds a test while it runs. When the last page check that passed did so while a save of the test was still open, Retest waits up to five seconds for the answer when the test ends, before its browser context closes, and then asks that check again. Such a test takes a little longer to end.
- **The HTML report.** Retest keeps Playwright's HTML report from opening by itself, and `npx playwright show-report` opens it.
