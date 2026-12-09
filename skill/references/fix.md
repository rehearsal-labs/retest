# Fix a red test

Make the app show what the test checks. The test says what a person should see; you fix the app.

Never change a check to get green. Do not edit, weaken, skip or delete a check, do not run `--update-snapshots` or `--update-screenshots`, and do not add `{ exact: false }`, `{ ignoreCase: true }`, a longer timeout or a `try` around it. If a check, or any other line of the test, looks wrong, stop and report instead: the file and line, what it expects, what the page shows, and why.

## The loop

1. Run the failing test and keep its screen open, naming the line its `test(` starts on:

       retest run tests/tasks.retest.ts:3 --keep

2. Read the short trace. Its first line names the line that failed:

       Failed saves a task                      tests/tasks.retest.ts:9   0:04
         step 2   write a title                 passed
         step 3   save it                       passed
         step 4   see it saved                  failed after 5.0s
                  expect testId "saved-task" toHaveText
                  expected: "Release checklist"
                  saw: "Saving failed"
         console  1 error   TypeError: title is undefined (tasks.js:41)
         network  POST /tasks 500
         rule     none
         screen   kept open as session s1       next: look s1

   `saw` is what the check found instead. `console` and `network` are the app's own errors, and often the cause. `rule` names a rule that refused a step: run `retest guide refused`.
3. Look at the kept screen: `retest session look s1` prints the address, what a person can act on, the page's text with its test ids, any dialog, and new errors. `--in 'region "Cookies"'` narrows it to one part.
4. Test an idea about the app on that screen with one line, without a new run. Ask the page something the trace does not say, such as whether the field still holds the title it was given:

       retest session try s1 'await expect(page.getByLabel("Title")).toHaveValue("Release checklist")'

   The kept screen shows the app as it fails, so a line that passes there tells you about the app, never what the test should check. Retest does not offer it for keeping.
5. Fix the cause in the app's code. Here `tasks.js:41` sends no title, so `POST /tasks` fails. The kept screen may still run the old code, and a line's action changes it for good: run again.
6. Run the same `retest run ... --keep` again; it closes the last screen. Repeat until green; a green run keeps no screen. If an answer never came, `retest session look s1 --trace` prints it again.
7. To stop before green, close the screen: `retest session close s1`. With one session open, a call may leave out its id.

An iOS test that fails only after another test may meet what that test left on the kept simulator, such as a photo or a setting. Run it alone to see. If it needs a new simulator, set `fresh: true` on its iOS target.

A green `retest session try` is not a pass. Only `retest run` decides whether the test passed.

You are done when `retest run` is green and `git diff` shows no change to the test.
