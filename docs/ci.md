# CI and containers

After this page you can run Retest in GitHub Actions, configure Ubuntu's Chromium sandbox, and run Retest in Docker with Chrome's sandbox on.

## GitHub Actions

Generate a starter workflow with `init`:

```sh
npx @rehearsal-labs/retest init --ci github
```

This writes `.github/workflows/retest.yml`. It checks out the repository, sets up Node `^24.12`, runs `npm ci`, and installs the browsers the config's targets run with `npx retest install --with-deps <browser>...` (Chromium, Firefox and WebKit when it cannot read the config). For Chromium, it adds an AppArmor step after the install. Then it runs `npm run typecheck:e2e` and `npm run test:e2e`, naming each `env()` variable `retest.config.ts` reads (for secrets and judges' credentials) as commented `env:` lines, or writing one example line when no readable config exists. Finally it uploads `.retest/runs`. The generated file has not yet been run on GitHub.

Before pushing that workflow to GitHub:

1. **Pass secrets in `env:`** for every `env('VAR')` secret and judge credential declared in `retest.config.ts`. Missing secret variables stop the run with exit 2 before any test starts.
2. **Strict mode is on by default.** Any test that passed with a rule warning exits 2. `{ raw: true }` tests run too, and are listed apart as "passed with raw access". Pass `--no-strict` or set `strict: false` in `retest.config.ts` only if you want warned runs to exit 0.
3. **Keep the AppArmor step on Ubuntu 24.04** when running `chromium()` outside Docker (added by `init --ci github`), or run inside Docker with the seccomp profile below.

Example workflow with secrets:

```yaml
name: Retest
on: [pull_request]
jobs:
  e2e:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: '^24.12' }
      - run: npm ci
      - run: npx retest install --with-deps chromium
      - run: npm run typecheck:e2e
      - run: npx retest run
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

Outside a container, a run of Playwright's Chromium stops with Chrome's sandbox error and prints the two AppArmor commands that write and load a profile for the exact Playwright Chromium binary (or headless shell). `retest init --ci github` includes an AppArmor step after installing Chromium (not yet run on GitHub). [`.github/workflows/ubuntu-sandbox.yml`](https://github.com/rehearsal-labs/retest/blob/main/.github/workflows/ubuntu-sandbox.yml) verifies those commands on `ubuntu-24.04`.

You can also run Retest in Docker with the seccomp profile below. `chrome()` outside a container on Ubuntu is not yet checked.

## Run in a Docker container

Retest runs in Docker with Chrome's sandbox on, as a non-root user, with zero added capabilities. Put this `Dockerfile` beside your `package.json`:

```dockerfile
FROM node:24-trixie-slim
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
RUN apt-get update && apt-get install --yes --no-install-recommends procps
WORKDIR /home/node/app
COPY package.json package-lock.json ./
RUN npm ci \
  && npx retest install --with-deps chromium \
  && chown -R node:node /home/node/app
COPY --chown=node:node . .
```

Put this `.dockerignore` beside it, so the image installs its own `node_modules`:

```text
node_modules
.retest
```

- `node:24-trixie-slim` is Node.js 24 on Debian 13. It has the `node` user the tests run as.
- `procps` gives Retest `ps`, which it uses to track the browser and server processes it starts. The slim image has no `ps`, and without it every test stops before it runs with `Could not read ownership of process`.
- The build runs as root, because `--with-deps` installs Chromium's system libraries with `apt-get`.
- `PLAYWRIGHT_BROWSERS_PATH` puts the browsers in `/ms-playwright`, where every user can read them. Without it they go to `/root/.cache/ms-playwright`, which the `node` user cannot open, and the run stops with `Executable doesn't exist`. The variable stays set in the image, so the run as `node` looks in the same folder.
- `chown` gives the project folder to the `node` user, because the run writes `.retest/runs` there.

Build the image, then run the tests:

```sh
docker build --tag my-tests .
docker run --rm --init --cap-drop ALL \
  --security-opt seccomp=node_modules/@rehearsal-labs/retest/docker/linux/chromium-seccomp.json \
  --user node \
  my-tests npx retest run
```

- `--user node` runs the tests as `node`. Chrome refuses to start its sandbox as root.
- Docker's default seccomp profile blocks the user-namespace calls Chrome's sandbox makes. Retest's package ships a profile at `node_modules/@rehearsal-labs/retest/docker/linux/chromium-seccomp.json` ([source](../docker/linux/chromium-seccomp.json)). It is Docker's default profile plus the five namespace and chroot rules Chromium's sandbox needs, so you can still pass `--cap-drop ALL`.
- Docker reads the profile on the machine that runs `docker run`. Run `npm ci` there first, or copy the file into your repository and name that path.
- `--init` reaps zombie processes left when a browser exits.

Docker gives `/dev/shm` 64 MB by default; pass `--shm-size` for large pages on Google Chrome.

The package's own [`docker/linux/Dockerfile`](../docker/linux/Dockerfile) is Retest's test image, not a base for your tests. It holds Google Chrome, Debian's Chromium, all three of Playwright's browsers and `ffmpeg`, and runs Retest's own checks.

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

In `junit.xml`, an unsteady test is not a failure or error.
Its `<testcase>` holds `<flakyFailure message="..." type="...">` with its first failure ([Retries](run.md#retries)).
When a test repeats under `--repeat-each`, JUnit test case names and GitHub annotations add `(repeat <n>)`.

Retest also reads GitHub Actions environment variables automatically:

- When `GITHUB_ACTIONS` is set and the reporter is not `jsonl`, Retest prints a `::error file=...,line=...::...` annotation for each failed check, and a `::warning` annotation for an unsteady test's first failure. Paths are relative to `GITHUB_WORKSPACE` when it is set.
- When `GITHUB_STEP_SUMMARY` is set, Retest appends a summary table to that file. The table lists `Tests`, `Unsteady` (when any test is unsteady), `Setups` (when the run has setups), `Files` (only when a file failed), `Time` and `Exit`, then one row per failed or unsteady test. `junit.xml` still counts setups with tests.
- How the annotations and summary table display on GitHub itself has not yet been checked.

Upload `.retest/runs` (or your `--output` folder) on `if: always()` so screenshots, diagnostics, `events.jsonl`, `result.json`, `report.html` and `junit.xml` are kept on failure.

## Run in shares and merge reports

Split test files across matrix jobs with `--shard=<i>/<n>`, then combine the share folders with `retest report merge`.

- Give every share the same files, filters (`--grep`, `--tag`, `--target`, `--last-failed`), strict setting and `--repeat-each`.
- Name `--output` without a leading dot (such as `retest-share-1`), so `actions/upload-artifact@v4` uploads every file.
- On `ubuntu-latest` (Ubuntu 24.04) outside Docker, add the AppArmor step above after installing Chromium.
- The merge job prints the terminal summary, writes one `report.html` into `retest-merged`, and exits with the merged run's exit code (never better than the worst share). The merged folder does not hold the shares' `logs/`.

```yaml
name: Retest

on: [push, pull_request]

jobs:
  test:
    runs-on: ubuntu-latest
    strategy:
      fail-fast: false
      matrix:
        share: [1, 2, 3, 4]
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: '^24.12'
      - run: npm ci
      - run: npx retest install --with-deps chromium
      - run: npx retest run --shard=${{ matrix.share }}/4 --output retest-share-${{ matrix.share }}
      - uses: actions/upload-artifact@v4
        if: ${{ !cancelled() }}
        with:
          name: retest-share-${{ matrix.share }}
          path: retest-share-${{ matrix.share }}
          retention-days: 7

  merge:
    runs-on: ubuntu-latest
    needs: test
    if: ${{ !cancelled() }}
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: '^24.12'
      - run: npm ci
      - uses: actions/download-artifact@v4
        with:
          pattern: retest-share-*
          path: retest-shares
          merge-multiple: false
      - run: >-
          npx retest report merge
          retest-shares/retest-share-1
          retest-shares/retest-share-2
          retest-shares/retest-share-3
          retest-shares/retest-share-4
          --output retest-merged
      - uses: actions/upload-artifact@v4
        if: ${{ !cancelled() }}
        with:
          name: retest-report
          path: retest-merged/report.html
          retention-days: 14
```

Shares and report merge are not yet checked on Firefox, WebKit, Electron or phones.
