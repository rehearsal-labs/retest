# Matchers reference

After this page you can look up every locator, page, layout, screenshot, value and AI check in Retest, along with options, negation rules and refused matchers.

## Locator and page matchers

All locator and page matchers run in Retest's own process, retry until they pass or `{ timeout }` expires, wait out in-flight navigations, and support `.not` and `expect.soft()`. Single-element matchers fail immediately as `ambiguous` when multiple elements match.

| Matcher | Passes when |
| --- | --- |
| `toBeVisible({ visible?, timeout? })` | 1 visible match (`visible: false` checks hidden) |
| `toBeHidden({ timeout? })` | 0 matches, or 1 hidden match (2+ fails `ambiguous`) |
| `toBeAttached({ attached?, timeout? })` | 1 attached match (`attached: false` checks 0 matches) |
| `toBeEnabled({ enabled?, timeout? })` | 1 enabled match (`enabled: false` checks disabled) |
| `toBeDisabled({ timeout? })` | 1 disabled match (native disabled or `aria-disabled="true"` on supporting roles) |
| `toBeEditable({ editable?, timeout? })` | 1 editable form control or `contenteditable` element (web only) |
| `toBeChecked({ checked?, timeout? })` | 1 checked checkbox, radio, switch, option or `aria-checked="true"` control (`mixed` is not checked) |
| `toBeEmpty({ timeout? })` | Empty input/textarea, or element with whitespace-only text including open shadow roots (web only) |
| `toBeFocused({ timeout? })` | 1 match that is the active element in a focused document (web only) |
| `toBeInViewport({ ratio?, timeout? })` | Element visible box intersects viewport by at least `ratio` (0 to 1), clipped by ancestor frames (web only) |
| `toBeLoaded({ timeout? })` | Visible `<img>` (or `<picture>`'s `<img>`) finished loading with non-zero natural size; lazy images far offscreen fail both ways until scrolled (web only) |
| `toHaveText(text \| RegExp \| list, { ignoreCase?, timeout? })` | Whole text equals string (zero-width spaces/soft hyphens stripped, whitespace collapsed) or matches `RegExp` raw; array checks all matches in order |
| `toContainText(text \| RegExp \| list, { ignoreCase?, timeout? })` | Text contains non-empty string or non-universal `RegExp` (empty strings and `/.*/` are refused as `usage`) |
| `toHaveValue(text \| RegExp, { timeout? })` | Exact field value (follows `<label>` to its control; writes known secrets as `{{name}}` in records) |
| `toHaveCount(n, { timeout? })` | Exactly `n` matches (visible or hidden) |
| `toHaveAttribute(name, value?, { ignoreCase?, timeout? })` | Attribute exists and optionally matches value (web only) |
| `toHaveClass(text \| RegExp \| list, { timeout? })` | Whole `class` attribute matches (web only) |
| `toHaveCSS(name, value \| RegExp, { timeout? })` | Computed CSS property matches (web only) |
| `toHaveId(id \| RegExp, { timeout? })` | Element `id` matches (web only) |
| `expect(page).toHaveURL(url \| RegExp \| URLPattern, { ignoreCase?, timeout? })` | Whole redacted page URL matches (predicate functions refused under R6) |
| `expect(page).toHaveTitle(title \| RegExp, { timeout? })` | Page title matches |
| `expect(page).toHaveSent({ method?, url, query?, headers?, body?, status?, times? }, { timeout? })` | The page sent a request since it opened that matches every part named; `expect(page.context())` reads every page of the context (web only) |

A test reads a secret its run typed as the secret's name, so it checks a field that holds the secret `password` with `toHaveValue('{{password}}')`, never with the value.

`toHaveSent` reads each request's method, address, headers, its body up to 65,536 characters, and its answer's status:

- A `url` that starts with `/` is compared with the request's path, on any origin. Another string is compared with the origin and path. Either may be a `page.route()` glob, and neither holds the query. A `RegExp` searches the whole address.
- `query` and `headers` match the names given, header names in any case. Headers the browser adds, such as `cookie`, are seen once the answer came. An object `body` matches its parts in a JSON body, a list in it whole and in order. A string matches the whole body.
- With `status`, the check waits for the answer. With `times`, it passes when the count is reached. `.not` waits only for the answer of a request it may match by `status` or `headers`.
- A secret matches by its value and shows as `{{name}}`. A miss lists up to three requests closest to the one asked for, and says when one failed or its body was cut.

### Negation and never-matched checks

- `.not.toBeVisible()`, `.not.toBeAttached()`, `.not.toBeInViewport()`, `.not.toHaveCount(n)` and `.not.toHaveText([...])` pass when zero elements match. Every other `.not` matcher requires 1 match (0 fails `not_found`).
- If every page check in a test passes on a locator that matched nothing during the test, the test triggers `Warning: R2 must-check` (`never_matched`). Check that an element appeared before checking that it disappeared.

Refused by name (`unsupported`): options `useInnerText`, `indeterminate`, `pseudo`, and matchers `toContainClass`, `toHaveJSProperty`, `toHaveRole`, `toHaveAccessibleName`, `toHaveAccessibleDescription`, `toHaveAccessibleErrorMessage`, `toHaveValues`.

## Layout matchers

Each layout matcher names a layout defect and passes while the defect is present; use `.not` to assert clean layout. Every measured element must be visible (at least 2 px each way); missing, hidden or ambiguous elements fail both ways. Checked on Chromium; Firefox and WebKit are not yet checked.

| Matcher | Measures |
| --- | --- |
| `toOverlap(other)` | Visible boxes of two separate elements share more than 4 px across and down |
| `toOverflowViewport()` | Visible box ends more than 1 px past the viewport's right edge |
| `toHaveClippedText()` | An `overflow: hidden \| clip` container cuts off more than 4 px of words (ignores scrollable containers, `text-overflow: ellipsis` and line clamps) |
| `expect(page).toScrollHorizontally()` | Document is more than 1 px wider than the viewport and does not hide horizontal overflow |
| `toBeMisaligned(edge, { with? })` | `edge` (`'left' \| 'right' \| 'top' \| 'bottom' \| 'center' \| 'middle'`) spreads more than 4 px across at least 2 matches (max 50 per locator) |

## Screenshot comparison (`toHaveScreenshot`)

```ts
await expect(page).toHaveScreenshot('dashboard')
await expect(page.getByTestId('chart')).toHaveScreenshot('chart', {
  mask: [page.getByTestId('clock')],
  maskColor: '#ff00ff',
  maxDiffPixels: 50,
  maxDiffPixelRatio: 0.001,
  threshold: 0.2,
  animations: 'disabled', // or 'allow'
  caret: 'hide',          // or 'initial'
  scale: 'css',           // or 'device'
})
```

- Baselines live at `__screenshots__/<test-file>/<name>-<engine>-<platform>.png`. Update baselines with `retest run --update-screenshots` (waits 1 second of stability before writing).
- Compares after pixels stay identical for 100 ms. Retest paints masks in its own process on isolated-world boxes and scrolls elements into view first.
- Missing baselines fail rather than silently passing. Failed comparisons save `<name>-<look>-expected.png`, `-actual.png` and `-diff.png` under `artifacts/<attempt>/<app>/`.
- Checked on Chromium, Firefox and WebKit (elements inside frames checked on Chromium; Firefox and WebKit frame screenshots not yet checked). Refused on Electron and native apps, and when `pixels.<app>.screenshots: 'never'`. While the guard on pictures is on, a failed comparison attaches no expected, actual or diff picture. `.not`, `fullPage`, `clip`, `omitBackground`, `stylePath` and `signal` are refused.

## ARIA snapshot comparison (`toMatchAriaSnapshot`)

```ts
await expect(page.getByRole('main')).toMatchAriaSnapshot(`
  - main:
    - heading "Checkout" [level=2]
    - button /Pay/
`)
await expect(page).toMatchAriaSnapshot('checkout', { timeout: 5000 })
```

- Compares the tree Playwright's `ariaSnapshot()` reads, line by line. The whole tree must match, unlike Playwright, where a snapshot may hold only part of the tree. Both sides first lose blank first and last lines and the indentation all their lines share.
- A name or a text written `/pattern/`, as in `- heading /Order #\d+/` or `- paragraph: /Total: \$\d+/`, matches as a RegExp search in it, while a text in quotes and a `/url:` line are compared as written. Every other line must be equal.
- Text with a line break, or that starts with `-` once trimmed, is the tree. Other text names a baseline at `__snapshots__/<test-file>/<name>.aria.yml`, one file for every engine and platform. Write baselines with `retest run --update-snapshots` (waits until the tree holds still for 1 second).
- `expect(page)` compares the tree of `body`. A locator must match one element.
- A secret the test typed reads as `{{name}}` in the tree, the baseline and the diff. A password field shows `•••`, never its value.
- Missing baselines fail. A failed comparison prints a line diff.
- On a phone or Mac app, a locator takes it with the same lines, patterns, baselines and diff. Retest builds the tree from the app's accessibility tree, each element type under one role ([ARIA snapshots on phones and Mac apps](../phones-and-desktop.md#aria-snapshots-on-phones-and-mac-apps)). `expect(app)` has no page form there.
- Checked on Chromium, Firefox and WebKit, on an iOS 26.5 simulator with WebDriverAgent and on an Android 15 emulator. Electron, Mac apps and iOS through `agent-device` are not yet checked. `.not` and an empty snapshot are refused, and so is Playwright's options-first form `toMatchAriaSnapshot({ name })`.

## Value matchers and `expect.poll`

Value matchers run immediately in the test process and do not count as page checks (R2). Passing a locator, page or promise fails (`.resolves` and `.rejects` are refused).

- `toBe`, `toEqual`, `toStrictEqual`, `toContain`, `toContainEqual`, `toMatch`, `toMatchObject`, `toHaveLength`, `toHaveProperty`, `toBeTruthy`, `toBeFalsy`, `toBeNull`, `toBeUndefined`, `toBeDefined`, `toBeNaN`, `toBeGreaterThan`, `toBeGreaterThanOrEqual`, `toBeLessThan`, `toBeLessThanOrEqual`, `toBeCloseTo`, `toBeInstanceOf`, `toThrow` / `toThrowError` (sync functions only), all with `.not`.
- `toEqual` and `toStrictEqual` match Playwright Test semantics and refuse values Playwright compares unsafely (`ArrayBuffer`, `SharedArrayBuffer`, `DataView`, `Promise`, `WeakMap`, `WeakSet`, `WeakRef`, `Blob`, `File`, opaque built-ins like `Intl`/`URLPattern`/`Request`/`Response`/`Temporal`, proxies around built-ins, errors differing only in extra fields, and asymmetric sets/maps).
- Asymmetric matchers (`expect.any`, `expect.objectContaining`, etc.) are refused by name.
- `expect.poll(fn, { timeout?, intervals? })` polls a read-only function with `toBe`, `toEqual`, `toContain` or `toMatch` (no `.not`, no page actions inside `fn` under R5).

## AI checks (`test.evaluate`)

```ts
await test.evaluate({
  judge: 'visual', // optional when defaultJudge is set
  requirement: {
    saved: 'The banner confirms the task was saved.',
    named: 'The banner names the saved task.',
  },
  evidence: [{ capture: 'screenshot' }, { diagnostics: 'console' }],
  context: 'Save errors are never acceptable.',
  mode: 'required', // or 'advisory'
  timeoutMs: 15_000,
})
```

- **Evidence types:** `{ capture: 'screenshot', app? }`, `{ text, label? }`, `{ recording: { step } | { lastMs }, app? }` (requires `accepts: ['frames']` and recording enabled), `{ diagnostics: 'console' | 'network' | ['console', 'network'], app? }` (requires `accepts: ['text']`).
- **Frame criteria kinds:** `{ kind: 'state' | 'seen' | 'never', requirement }`. Partial frame capture never allows a pass (becomes `inconclusive`); `seen` without a witnessed frame is always `inconclusive`.
- **Verdicts:** required `fail` exits 1 (`evaluation_failed`); required `inconclusive` or `error` exits 2; advisory non-pass adds a warning and never stops a run. An AI check whose screenshot or recording frames are blocked by the guard on pictures ends `error` (`Retest took no picture of <app> because a secret it typed may show there.`). A passed AI check never satisfies R2/R3 on its own.
- **Built-in adapter:** `retest/evaluation/ai-sdk` (optional peers `ai` plus `@ai-sdk/anthropic`, `@ai-sdk/openai` or `@ai-sdk/azure`). Options: `provider` (`'anthropic' | 'openai' | 'azure'`), `model`, `baseURL?` (or `resourceName` for Azure), `temperature?`, `topP?`. Credentials: `{ apiKey: env('...') }`. Custom adapters export a default `EvaluatorFactory`.
- Checked against local provider stand-ins for Anthropic, OpenAI and Azure, and one live Azure AI Foundry deployment; live Anthropic and OpenAI calls are not yet checked.
