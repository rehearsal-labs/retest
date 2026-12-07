# When Retest refuses or warns

A refusal means the step, done another way, would prove something false. It is part of the answer, not an obstacle.

Every refusal starts with the rule's id and ends with what to do:

    Refused: R7 real-input
    Could not click getByRole('button', { name: 'Pay now' }) within 5000 ms: another element, <div class="cookie-banner">, covers its centre.
    Close what covers it first, or check that it belongs there.

1. Read the id. `retest guide rules` says what each rule protects.
2. Do what the last line says.
3. Never look for a way around the rule. Do not reach the element another way, drop the step, add a longer timeout or turn the check into one that cannot fail.
4. If the refusal shows a bug in the app, fix the app. A banner over "Pay now" stops every customer too.
5. If doing what it says would change a check, stop and report instead.

## Warnings

A warning keeps the test green. Retest does not accept that test as proof, so the run fails:

    Warning: R2 must-check
    There are no checks in this test.
    Add an expect() on the page for what the person should see at the end.

- "There are no checks": the test checks nothing. Add an `expect` on the page.
- "Nothing in this test checked the page": its checks only compared values, such as `expect(1).toBe(1)`, or only an AI check passed. Add a check of the page.
- "Only a hook or a fixture checked the page": only a hook or a fixture ran an `expect` on the page. Add an `expect()` in the test itself.

A test with a warning is not done. The test passes, but Retest does not accept it as proof. The short trace names the test `WARNING`. Every run is strict by default and counts only clean proof. So a warning makes the run exit 2. Fix the test. `retest run --no-strict`, `strict: false` in the config, or the `run` tool's `strict: false` lets the run exit 0, and the warning stays.

`retest session try` gives no R2 warning: one line that only clicks is not a test. The test you write still needs its checks.

## Not a pass, and not a failure of the app

- `outcome_unknown`: the browser was lost after an input went out, so nobody knows if it arrived.
- `session_lost`: the browser was lost before the input went out.
- `not_run`: the test did not run, often because a setup it needs failed.

None of these is green. Find why the browser or the app went away, from the run's logs and the app's own, then run again.

When a rule looks wrong for this app, say so to the person, with the refusal as Retest printed it. Do not change the test to get past it.
