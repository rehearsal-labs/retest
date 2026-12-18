# What Retest can verify

Retest observes how your tests interact with the browser. The scope of each verdict depends on what Retest can see and change.

## What Retest observes

Retest uses your project’s Playwright browser server and a reporter. Together they associate browser activity and assertions with each test.

| Activity | Examples |
| --- | --- |
| User actions | Clicks, taps, form input, selections, and keyboard input |
| Page assertions | `toHaveText()` and `toBeVisible()` |
| Value assertions | `expect(total).toBe(47)` |
| Selector waits | Successful `waitForSelector()` and `locator.waitFor()` calls |
| Page reads | `isVisible()`, `textContent()`, `inputValue()`, and `count()` |
| Browser requests | Method, URL without the query, status, and response source |

A selector wait can show that the test checked a condition. A timeout alone can’t show that a simulated failure caused an assertion to fail.

## Which steps Retest can change

Retest can [simulate a failed save or a skipped action](breaks.md). It focuses on the last eligible steps before the final check. Earlier steps can still have gaps.

- **Requests.** Only saves to the page’s host qualify. A page on `www.example.com` can call `api.example.com`, but Retest won’t simulate a failure for that request.
- **Keyboard input.** Retest can skip `press()`, `type()`, or `insertText()`. It leaves separate `down()` and `up()` calls intact.
- **Setup.** Retest excludes fixture and hook actions. It can verify a separate [sign-in project](breaks.md#shared-logins-and-tests-in-a-fixed-order) as its own test.

## What falls outside verification

Tests that launch their own browser or override `connectOptions` can bypass Retest. Requests made through the `request` fixture or `route.fetch()` also run outside the page.

The browser receives a simulated error before the save reaches the server. That tells you how the page and test respond to the failure. To check how the server handles a rejected write, test the server directly.

## What changes during a run

- Use `saveAs()` for downloads and videos. `download.path()` and `video.path()` are unavailable over the browser connection.
- A pending save can add up to five seconds while Retest [rechecks the final assertion](rules.md#checks-that-pass-too-early).
- Retest disables retries from the Playwright config and keeps the HTML report closed. Open it with `npx playwright show-report`.

## Protect test data

Retest redacts save URLs and action selectors in its public results. The keyboard finding omits the typed text. Playwright’s original test names, errors, traces, and attachments can still contain private data. Keep credentials out of test titles and restrict access to reports.
