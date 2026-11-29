# Probes A2 and A4

Two measurements for the round "Retest on Playwright". This folder is a small project of its own, with Playwright at
one exact version as its only dependency. It is not part of Retest's package, and it lives on the branch
`probe/a2-input-and-popups` only.

- A2: how far an input got. For `click`, `dblclick`, `hover`, `tap`, `fill`, `press`, `check`, `dragTo` and
  `setInputFiles`, each failure stage runs in a process of its own. Playwright's error is kept word for word. What
  really happened comes from two places: Playwright's own protocol log (every input message it wrote to the browser,
  and whether the browser answered), and the page's listeners, which report each event to the probe's server as it
  happens, so the record survives a page or a browser that dies a moment later.
- A4: the popup blocker. Windows a page opens with and without a click, on each engine as Playwright ships it and with
  the blocker put back.
- The five facts of SURFACE part 5, checked again on this version.
- `src/pin.ts`: the test that would fail if a later Playwright changed the signs the driver's rule reads.

It runs on GitHub only, from `.github/workflows/probe.yml`, on every push to a `probe/**` branch: Linux, macOS and
Windows, each with Chromium, Firefox and WebKit. Each job uploads its `results/` folder, and the last job joins them into
`report.md` and `errors.md`.

```sh
node src/main.ts <chromium|firefox|webkit> [case filter]   # every case, the facts and the popups for one engine
node src/pin.ts <chromium|firefox|webkit>                  # the pin test
node src/report.ts <folder of results>                     # joins the results
```

`PLAYWRIGHT_BROWSERS_PATH` must name the folder the browsers were installed in: the probe finds the browser's processes
by it, to kill them.
