# The nine rules

Each rule stops a test from going green while the app is broken, or a secret from leaving the run.
A refusal or a warning starts with the rule's id, such as `Refused: R1 secret-stays-out`, says what
happened, and ends with what to do.

**R1 secret-stays-out.** The test names a secret and never holds its value. Retest types it.
- Retest says: `Retest did not type the secret "password": the page is on http://localhost:4173, and it may be typed only on http://127.0.0.1:4173.`
- Instead: add the origin to `secretOrigins` in `retest.config.ts` if it belongs there, and fill the field with `secret('password')`.

**R2 must-check.** A test that proved nothing is never a clean pass. A forgotten `await` fails.
- Retest says: `No check ran in this test.` Or: `Nothing in this test checked the page.` Or: `Only a hook or a fixture checked the page.`
- Instead: end with an `expect` on the page for what the person should see.
  A warning keeps the test green, but it is not proof, and it fails a strict run.

**R3 no-model-decides.** A model never acts and never passes a test. Its answer can only fail one.
- Retest says: a test whose only passed checks are AI checks gets R2's warning.
- Instead: add a check of the page beside the AI check.

**R4 unfinished-is-not-a-pass.** What Retest could not finish never reads as a pass.
- Retest says: `outcome_unknown`, `session_lost` or `not_run`.
- Instead: never report it as green. Find why the browser or the app went away, then run again.

**R5 failure-is-final.** Nothing turns a failure into a pass: not a rerun, a later check, a `catch`.
- Retest says: the test keeps its first failure, whatever runs after it. A test that passes on a retry is unsteady, never passed.
- Instead: fix the cause. Do not wrap a check in `try`, or run again until it happens to pass.

**R6 runner-judges.** A pass on the page is the runner's judgement, on a look it recorded.
- Retest says: `expect(await page.title()).toBe('Paid')` is no look at the page, so R2 warns.
- Instead: check the page itself: `await expect(page).toHaveTitle('Paid')`.

**R7 real-input.** Clicks and keys are the browser's own input, on an element a person can reach.
- Retest says: `Could not click getByRole('button', { name: 'Pay now' }) within 5000 ms: another element, <div class="cookie-banner">, covers its centre.`
  Under `Refused: R7 real-input` when Retest's guard stopped the press, with what to do.
- Instead: do what a person does first, such as closing the banner. There is no `force`.
  A cover that should not be there is a bug in the app.

**R8 nothing-unasked.** A dialog or a file picker nobody waited for fails the action.
- Retest says: `The page opened an alert dialog that says "Card declined" while Retest tried to click getByRole('button', { name: 'Pay now' }). Retest dismissed it.`
- Instead: if the dialog belongs there, wait for it: `page.dialog(() => payNow.click())`.
  If it does not, the app is wrong.

**R9 whole-text.** Names and text match whole and with their case, unless the test says otherwise.
- Retest says: `No element has the text "Sign in". Found "Sign in to Acme". Your text is a part of it.`
- Instead: when you write a test, write the whole text a person sees. On a red test, the page may be wrong. Read `retest guide fix`, and change the app, not the check.

What to do with a refusal or a warning: `retest guide refused`.
