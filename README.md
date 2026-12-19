<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/rehearsal-labs/retest/main/docs/assets/retest-dark.svg">
    <img alt="retest" src="https://raw.githubusercontent.com/rehearsal-labs/retest/main/docs/assets/retest-light.svg" width="600">
  </picture>
</p>

<p align="center"><b>The test verification engine for AI coding agents.</b></p>

<p align="center">
  <a href="docs/getting-started.md">Getting started</a> ·
  <a href="docs/how-it-works.md">How it works</a> ·
  <a href="skill/SKILL.md">Agent skill</a> ·
  <a href="docs/reference/cli.md">Reference</a>
</p>

Retest is an open-source tool that helps developers and AI coding agents verify the effectiveness of their tests.

Our goal is to make verifying a test as easy as running it. Retest simulates failures in the browser and shows you which tests detect them.

## Supported frameworks

Retest currently supports [Playwright](https://playwright.dev/) for end-to-end web testing.

## Features

- Works with your existing tests, fixtures, and configuration
- [Simulates failures](docs/how-it-works.md#simulated-failures) in the browser without changing your app
- Flags [tests that pass too early or ignore failed assertions](docs/how-it-works.md#verification-rules)
- [Reports](docs/understanding-results.md) what each test detected, what it missed, and when the evidence is inconclusive
- Runs locally in Chromium, Firefox, and WebKit with no AI model required
- Includes a [coding agent skill](skill/SKILL.md), a [command-line interface](docs/reference/cli.md), and a [TypeScript API](docs/reference/javascript-api.md)

## Getting started

From your Playwright project, run the beta with Node.js 22+ and `@playwright/test` 1.66.0+.

```sh
npx retest init
```

Choose projects and tests. Retest offers to install a development dependency, add the bundled skill for your coding agents and set up GitHub Actions. Each step is optional. Confirm the initial run only when sign-ins and writes are safe to repeat.

Open the HTML report at `retest-report/index.html` to compare Playwright results with Retest verdicts. **Verified** means the test detected every simulated failure. **No simulation** means there was no eligible action or write request. For later runs, agents and CI, use `npx retest verify`. It runs without prompts and forwards arguments to Playwright.

Read [Getting started](docs/getting-started.md) or learn [how Retest works](docs/how-it-works.md).

## Contributing

Contributions are welcome! See the [contributing guide](CONTRIBUTING.md) to get started.

## Licence

[Apache-2.0](LICENSE). Retest is made by [Rehearsal](https://rehearsal.dev).

## Acknowledgments

Thank you to [Blake Embrey](https://github.com/blakeembrey), who published the earlier `retest` package on npm, for passing the package name on to us.
