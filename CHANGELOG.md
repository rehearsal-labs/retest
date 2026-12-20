# Changelog

## 2.0.0-beta.1

- See where a test failed and whether its body ran in the API, terminal and HTML report.
- Rerun individual tests when possible while keeping required setup and serial order.
- Limit sensitive output and clean up Playwright artifacts after each run. Protect files your tests and reporters save separately.

## 2.0.0-beta.0

First public beta of Retest, the test verification engine for AI coding agents.

- Verify existing Playwright tests without rewriting them.
- Simulate failed requests and skipped actions.
- Explore verification results in an interactive HTML report.
- Integrate Retest into your workflow with the [CLI](docs/reference/cli.md), [TypeScript API](docs/reference/javascript-api.md) and coding agent skill.
- Support for Chromium, Firefox and WebKit.
