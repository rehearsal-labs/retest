# Probe A3: the recorder

A measurement for step 2 of "Retest on Playwright". It lives on the branch `probe/a3-recorder` and is never merged.
It is not part of Retest's package.

Today a recording needs `retest-media`, a Rust program, and the machine's ffmpeg. This probe asks whether
Playwright's frame stream (`page.screencast.start({ onFrame })`) and Playwright's own ffmpeg give a recording that
matches. It uses only Playwright's public API, on one engine per run:

- `stream`: the frames' format and size, their rate on a moving and a still page, each frame's age against the
  time the page drew it, start and stop, restarts, and frames across a new document.
- `slowReceiver`: a callback that takes 250 ms, and a process that is busy 400 ms of every second.
- `tearing`: 1200 frames of a page that draws the same time into nine blocks in one paint. A frame whose blocks
  disagree is torn; one behind the frame before it, or more than 500 ms old, is stale.
- `secretPause`: the canary colours of `tests/integration/recording-pixels.test.ts`, blue, then red while a
  value is typed, then green. No red frame may be kept after the stream starts again, or be in the video.
- `encoding`: 60 seconds of a moving and a still page at 1280 by 720, through Retest's cadence at 10 frames a
  second, encoded by Playwright's ffmpeg with each codec its build has. Size, processor time, and whether each
  video frame shows the frame its time maps to.
- `ownOutputs`: what Playwright draws into frames or writes to disk on its own.

Run on GitHub by pushing the branch: `.github/workflows/probe.yml` runs every engine on Linux, macOS and Windows and
uploads `result.json`, a short sample video and any torn frames. Nothing of it runs on the founder's Mac.

```sh
node src/main.ts --engine webkit --out results/webkit
node src/main.ts --engine chromium --only stream,tearing
```
