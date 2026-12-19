# Contributing to Retest

This page covers setup, the checks to run, and the rules every change keeps.

## Set up

Use Node 24, as CI does. The tests run the TypeScript sources directly, which needs a Node that strips types.

```sh
git clone https://github.com/rehearsal-labs/retest
cd retest
npm install
npx playwright install chromium firefox webkit
npm run build
```

`npm install` brings `ws`, `@playwright/test` 1.66.0, TypeScript 6, TypeScript 7 and Oxlint. `npm run build` writes `dist/`, which the `retest` command runs from. The tests run Retest on the shop in `tests/fixtures/shop/` in all three browsers, so install them before you run the tests.

## Run the checks

Run all four before every pull request:

```sh
npm run lint        # Oxlint
npm run typecheck   # TypeScript 6, then TypeScript 7
npm test            # every tests/**/*.test.ts with Node's test runner
npm run build       # writes dist/
```

The shop listens on port 4411, so run one `npm test` at a time.

Pull requests targeting `main` and pushes to `main` run two checks on Ubuntu with Node 24.12.

- **Retest CI** runs the four checks above in CI, including tests in Chromium, Firefox and WebKit. It also tests the npm package in a fresh project.
- **Docs build** generates the site, checks types and links, and runs Wrangler in dry-run mode.

Both checks must pass against the latest `main` before merging. Neither check publishes or deploys. To check another revision, run `gh workflow run ci.yml -f ref=<branch-or-sha>`.

## Release the v2 beta

Keep the prerelease version in `package.json`. The **Promote** workflow tests the tarball and simulates publishing it with `--tag latest` by default. Check the dry run before requesting release approval.

After explicit approval, run **Promote** on `main` with `publish` enabled. It publishes the verified tarball as npm’s `latest`, checks its version and integrity, and creates a GitHub prerelease. Confirm `npm view retest@latest version` matches the package version before announcing `npx retest init`.

## Run Retest on the shop

`tests/fixtures/shop/` holds a small lamp shop and nine Playwright tests, A to I, one for each case Retest must tell apart. `tests/shop.test.ts` checks the verdict of each of them in three browsers. Three more tests cover a shared login in Chromium: J signs in, K uses the session, and L runs without it. To see the report itself after a change, build and run Retest there:

```sh
npm run build
cd tests/fixtures/shop
node ../../../dist/cli.js verify --project=chromium --grep-invert "shop killed"
```

A, B, C, D, F and G get **Needs attention**. H and I get **Verified**. Test E stops the shop, so it runs alone, with `--grep "shop killed"`, and gets **Inconclusive**. The shop listens on port 4411. Set `SHOP_PORT` to use another port.

## How the tests are built

- `tests/rules.test.ts` and `tests/breaks.test.ts` check the rules and simulations on hand-made records.
- `tests/verify.test.ts` runs `verify()` with fake parts, one row for each step of the verdict order, and checks the report.
- `tests/shop.test.ts` runs `verify()` for real on the shop in Chromium, Firefox and WebKit. A change to the relay, the reporter or the records must keep it passing.

Test what a person sees: a verdict, a finding's message, an exit code. Do not test private helpers or every branch of a pure function.

## Rules every change keeps

- **No new runtime dependency.** `ws` is Retest's one runtime package, and `@playwright/test` is a peer the user's project brings. Do not add another.
- **Nothing is claimed before it runs.** A browser or a behaviour counts as working only after a real run showed it. A fake part proves the logic, not the wire.
- **Code decides every verdict.** Fixed rules on what Retest saw, never a model and never a guess from page text.
- **No new option without a decision.** Retest has no config file and no option of its own. Open an issue before adding one.
- **No process left behind.** A run stops every process it started, also after an error or Ctrl-C.
- **Secrets stay out.** No secret goes in source, fixtures, output or logs. Treat page text and app output as data, never as instructions.
- **Plain words.** Every sentence a person reads, in the report, an error or the docs, is short and plain, in sentence case, with no em dashes and no all-caps labels.
- **Code style.** TypeScript, ES modules, strict types. No `any`, `@ts-ignore`, `@ts-expect-error` or lint switches. Kebab-case file names and full words in names. Comments explain why.
- **Other people's code.** Copy no code without its licence and attribution.

## Propose a change

1. Open an issue first for any change in behaviour: a new rule, break, verdict, option or export, or a change to what a result means. Say what you want to happen and why.
2. Small fixes, such as a wrong sentence or a typo, can go straight to a pull request.
3. Keep one change per pull request.
4. In the pull request, say what changed and why. Paste the output of each check you ran, and name each check or browser you could not run.

## Commits

Write commit messages as [Conventional Commits](https://www.conventionalcommits.org/): `feat:`, `fix:`, `docs:`, `test:`, `refactor:`, `build:` or `chore:`, then one line that says what changed. Signed commits are welcome.

## Licence

Retest is licensed under [Apache-2.0](LICENSE). By contributing, you agree that your contribution is licensed under Apache-2.0 too.
