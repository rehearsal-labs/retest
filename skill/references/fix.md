# Fix a red test

Make the app show what the test checks. The test says what a person should see; the app is what you fix.

Never change a check to get green. Do not edit, weaken, skip or delete a check, and do not add `{ exact: false }`, a longer timeout or a `try` around it. If a check, or any other line of the test, looks wrong, stop and report instead: the file and line, what it expects, what the page shows, and why.

## The loop

1. Run the one failing test and keep its screen open. Name the file and the line its `test(` starts on:

       retest run tests/checkout.retest.ts:8 --keep

2. Read the short trace. Its first line names the line that failed:

       FAIL pays for a cart                     tests/checkout.retest.ts:22   0:14
         step 6   click "Pay now"               done
         step 7   expect "Order #" visible      failed after 5.0s
                  saw: alert "Card declined"
         console  1 error   TypeError: total is undefined (cart.js:88)
         network  POST /orders 500
         rule     none
         screen   kept open as session s1       next: look s1

   `saw` is what the check found instead. `console` and `network` are the app's own errors, and often the cause. `rule` names a rule that refused a step: run `retest guide refused`.
3. Look at the kept screen: `retest session look s1`. It prints the address, what a person can act on, any dialog, and new console errors and failed requests. Narrow it to one part with `--in`, naming the part as the look names it: `retest session look s1 --in 'region "Cookies"'`.
4. Test an idea about the app on that screen with one line, without a new run. Ask the page something the trace does not say, such as whether the cart still holds what the order needs:

       retest session try s1 "await expect(page.getByRole('link', { name: 'Cart (3)' })).toBeVisible()"

   The kept screen shows the app as it fails, so a line that passes there tells you about the app, never what the test should check. Retest does not offer it for keeping.
5. Fix the cause in the app's code. Here `cart.js:88` sends no total, so `POST /orders` fails.
6. Run the same `retest run ... --keep` again. It closes the screen the last run kept. Repeat from step 2 until green. A green run keeps no screen, so nothing is left to close. If its answer never came, `retest session look s1 --trace` prints the trace again.
7. To stop before green, close the screen: `retest session close s1`. With one session open, a call may leave out its id.

A green `retest session try` is not a pass. Only `retest run` decides whether the test passed.

You are done when `retest run` is green and `git diff` shows no change to the test.
