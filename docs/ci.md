# CI and containers

After this page you can run Retest in GitHub Actions, configure Ubuntu's Chromium sandbox, and run Retest in Docker with Chrome's sandbox on.

## GitHub Actions

Generate a starter workflow with `init`:

```sh
npx @rehearsal-labs/retest init --ci github
```

This writes `.github/workflows/retest.yml`, which checks out the repository, sets up Node.js 24, runs `npm ci`, installs the configured browser with `npx retest install --with-deps <browser>`, runs `npm run typecheck:e2e` and `npm run test:e2e`, and uploads `.retest/runs` as a build artifact.

Before pushing that workflow to GitHub:

1. **Pass secrets in `env:`** for every `env('VAR')` secret declared in `retest.config.ts`. Missing secret variables stop the run with exit 2 before any test starts.
2. **Add `--strict`** (or `strict: true` in `retest.config.ts`) if you want tests that pass with a rule warning to fail CI.
3. **Configure AppArmor on Ubuntu 24.04** when running `chromium()`, as described below, or run inside a container with the seccomp profile.

Example workflow with secrets and strict mode:

```yaml
name: Retest
on: [pull_request]
jobs:
  e2e:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: 24 }
      - run: npm ci
      - run: npx retest install --with-deps chromium
      - run: npm run typecheck:e2e
      - run: npx retest run --strict
        env:
          APP_PASSWORD: ${{ secrets.APP_PASSWORD }}
      - uses: actions/upload-artifact@v4
        if: always()
        with: { name: retest-runs, path: .retest/runs }
```

## CI behavior and `test.only`

- When `CI` is set (to anything other than empty, `0` or `false`), any `test.only` or `test.describe.only` fails the run with exit 2 before any browser starts. Pass `--allow-only` to override.
- Point tests at a preview deployment without editing the config by passing `--base-url https://preview.example.com` (or `--base-url web=https://preview.example.com`).
- On cancellation, SIGTERM stops the run cleanly with exit 143, writes `result.json`, closes browsers, stops app servers and deletes saved sign-in states.
- SIGKILL or `taskkill /F` leaves no result. Saved sign-in state, with its session cookies, stays in `<run>/states/`, and `retest inspect` reads the folder as incomplete.

## Run on Ubuntu 23.10 and later

Retest never disables Chrome's sandbox. Ubuntu 23.10 and later (including GitHub's `ubuntu-24.04` runners) restrict unprivileged user namespaces with AppArmor. Ubuntu ships a profile for Google Chrome at `/opt/google/chrome/chrome`, but not for Playwright's Chromium under `~/.cache/ms-playwright`.

Outside a container, a run of Playwright's Chromium stops with Chrome's sandbox error and prints the two AppArmor commands that write and load a profile for the exact Playwright Chromium binary (or headless shell). [`.github/workflows/ubuntu-sandbox.yml`](../.github/workflows/ubuntu-sandbox.yml) verifies those commands on `ubuntu-24.04`.

You can also run Retest in Docker with the seccomp profile below. `chrome()` outside a container on Ubuntu is not yet checked.

## Run in a Docker container

Docker's default seccomp profile blocks the user-namespace syscalls Chrome's sandbox requires. Run Retest in Docker with three flags and zero added capabilities:

1. A non-root user (`--user node`). Chrome refuses to start its sandbox as root.
2. The seccomp profile [`docker/linux/chromium-seccomp.json`](../docker/linux/chromium-seccomp.json), which adds only the five namespace/chroot rules Chromium's sandbox needs to Docker's default profile so you can still pass `--cap-drop ALL`.
3. `--init` to reap zombie processes left when a browser exits.

```sh
docker run --rm --init --cap-drop ALL \
  --security-opt seccomp=docker/linux/chromium-seccomp.json \
  --user node \
  <image> npx retest run
```

Docker gives `/dev/shm` 64 MB by default; pass `--shm-size` for large pages on Google Chrome. Retest's own Linux CI runs through [`docker/linux/Dockerfile`](../docker/linux/Dockerfile) and [`docker/linux/run.sh`](../docker/linux/run.sh).

## Reports and GitHub Actions

Pass `--reporter junit` to print the terminal report and write `<run>/junit.xml`. The default path is `.retest/runs/<time>/junit.xml`, or `<dir>/junit.xml` with `--output <dir>`:

```yaml
- name: Run Retest
  run: npx retest run --reporter junit --output .retest/ci
- name: Upload JUnit report
  if: always()
  uses: actions/upload-artifact@v4
  with:
    name: retest-junit
    path: .retest/ci/junit.xml
```

Retest also reads GitHub Actions environment variables automatically:

- When `GITHUB_ACTIONS` is set and the reporter is not `jsonl`, Retest prints a `::error file=...,line=...::...` annotation for each failed check. Paths are relative to `GITHUB_WORKSPACE` when it is set.
- When `GITHUB_STEP_SUMMARY` is set, Retest appends a summary table to that file. The table lists `Tests`, `Files` (only when a file failed), `Time` and `Exit`, then one row per failed test.
- How the annotations and summary table display on GitHub itself has not yet been checked.

Upload `.retest/runs` (or your `--output` folder) on `if: always()` so screenshots, diagnostics, `events.jsonl`, `result.json`, `report.html` and `junit.xml` are kept on failure.
