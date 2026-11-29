# Probe A1

Measures where Retest's guard on keys and its last check before a secret is typed can live on Playwright 1.65.1, on
Chromium, Firefox and WebKit. It is its own project, not part of Retest's package, and runs only on GitHub, from
`.github/workflows/probe.yml` on a `probe/**` branch.

- `src/guard-source.ts`: the guard, as page source, the same on every route.
- `src/routes.ts`: the three places it can live. A finder Playwright runs apart from the page (`contentScript`), a
  world of Chrome's own protocol (Chromium only, with site isolation on and off), and an init script in the page's
  own world.
- `src/site.ts`: three origins and the pages, a hostile one among them.
- `src/cases.ts`: the cases, each graded `holds`, `limit`, `fails` or `error`.
- `src/secret-log.ts`: what Playwright writes about a typed value when each typing call fails, and under `DEBUG`.

`npm run probe` writes `results/<system>-<engine>.json` and `.md`.
