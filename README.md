<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/rehearsal-labs/retest/main/docs/assets/retest-dark.svg">
    <img alt="retest" src="https://raw.githubusercontent.com/rehearsal-labs/retest/main/docs/assets/retest-light.svg" width="600">
  </picture>
</p>

<p align="center"><b>The test verification engine for AI coding agents.</b></p>

<p align="center">
  <a href="docs/start.md">Getting started</a> ·
  <a href="docs/introduction.md">Documentation</a> ·
  <a href="skill/SKILL.md">Agent skill</a> ·
  <a href="docs/reference/verify.md">API reference</a>
</p>

Retest is an open-source tool that helps developers and AI coding agents verify the effectiveness of their tests.

Our goal is to make verifying a test as easy as running it. Retest simulates a failed save or a skipped click in the browser and shows you which tests catch it.

## Supported frameworks

Retest currently supports [Playwright](https://playwright.dev/) for end-to-end web testing.

## Features

- Works with your existing tests, fixtures, and configuration
- [Simulates failures](docs/breaks.md) in the browser without changing your app
- Flags [tests that pass too early or ignore failed assertions](docs/rules.md)
- [Reports](docs/verdicts.md) what each test caught, what it missed, and when the evidence is inconclusive
- Runs locally in Chromium, Firefox, and WebKit with no AI model required
- Includes a [coding agent skill](skill/SKILL.md), a [command-line interface](docs/ci.md), and a [TypeScript API](docs/reference/verify.md)

## Getting started

Install the beta in your Playwright project. You’ll need Node.js 22+ and `@playwright/test` 1.66.0+.

```sh
npm install -D retest@beta
npx retest verify
```

Use a test environment with data you can reset. Retest reruns your tests, including sign-ins and writes.

Explore the [quick start](docs/start.md) or learn [what Retest can verify](docs/what-retest-sees.md).

## Contributing

Contributions are welcome! See the [contributing guide](CONTRIBUTING.md) to get started.

## Licence

[Apache-2.0](LICENSE). Retest is made by [Rehearsal](https://rehearsal.dev).

## Acknowledgments

Thank you to [Blake Embrey](https://github.com/blakeembrey), who published the earlier `retest` package on npm, for passing the package name on to us.
