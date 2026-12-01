// Lane G1, a measurement that comes out once it has answered: how a look into a frame was held after a click that posts
// the frame's form, for browser-leaving-page on macOS. Timed lines of the guard's verdict and of the frame's request,
// its end and its commit, at most 400 of them; addresses are the test's own pages.

/** The measurement's lines so far. */
export const frameTrace: string[] = []

/** Adds a timed line to the measurement. */
export function traceFrame(line: string): void {
  if (frameTrace.length < 400) frameTrace.push(`${performance.now().toFixed(1)} ${line}`)
}
