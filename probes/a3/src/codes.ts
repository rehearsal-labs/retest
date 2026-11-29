// The probe pages draw the moment they paint as a block of 12 black and white cells, a Gray code of which 10 ms tick of
// the epoch it is, so any picture of the page says when the page drew it. Two pictures one tick apart differ in one cell.
// The code wraps every 40.96 s, so a reading is placed by the arrival time it is nearest to.

/** An image as three bytes a pixel, red, green and blue, row by row. */
export type Rgb = { readonly width: number; readonly height: number; readonly data: Uint8Array }

/** A part of an image as fractions of its width and height. */
export type Area = { readonly x: number; readonly y: number; readonly width: number; readonly height: number }

export const TICK_MS = 10
export const CODE_COLUMNS = 4
export const CODE_ROWS = 3
export const CODE_CELLS = CODE_COLUMNS * CODE_ROWS
export const TICK_COUNT = 2 ** CODE_CELLS

export type CodeReading = { readonly ok: true; readonly tick: number } | { readonly ok: false; readonly problem: string }

/** The mean of red, green and blue over an area of the image. */
export function meanColour(image: Rgb, area: Area): [number, number, number] {
  const left = Math.max(0, Math.floor(area.x * image.width))
  const top = Math.max(0, Math.floor(area.y * image.height))
  const right = Math.min(image.width, Math.max(left + 1, Math.floor((area.x + area.width) * image.width)))
  const bottom = Math.min(image.height, Math.max(top + 1, Math.floor((area.y + area.height) * image.height)))
  let red = 0
  let green = 0
  let blue = 0
  let count = 0
  for (let y = top; y < bottom; y++) {
    for (let x = left; x < right; x++) {
      const at = (y * image.width + x) * 3
      red += image.data[at] ?? 0
      green += image.data[at + 1] ?? 0
      blue += image.data[at + 2] ?? 0
      count += 1
    }
  }
  return count === 0 ? [0, 0, 0] : [red / count, green / count, blue / count]
}

/** Reads the tick a code block shows: the middle half of each cell, black below 64 and white above 192, never guessed. */
export function readCode(image: Rgb, area: Area): CodeReading {
  let gray = 0
  for (let index = 0; index < CODE_CELLS; index++) {
    const column = index % CODE_COLUMNS
    const row = Math.floor(index / CODE_COLUMNS)
    const cellWidth = area.width / CODE_COLUMNS
    const cellHeight = area.height / CODE_ROWS
    const [red, green, blue] = meanColour(image, { x: area.x + (column + 0.25) * cellWidth, y: area.y + (row + 0.25) * cellHeight, width: 0.5 * cellWidth, height: 0.5 * cellHeight })
    const brightness = (red + green + blue) / 3
    if (brightness > 64 && brightness < 192) return { ok: false, problem: `cell ${index} is neither black nor white (${brightness.toFixed(0)})` }
    gray = (gray << 1) | (brightness >= 192 ? 1 : 0)
  }
  let tick = gray
  for (let shift = gray >> 1; shift > 0; shift >>= 1) tick ^= shift
  return { ok: true, tick }
}

/** How many ticks `later` is after `earlier`, across the wrap; negative when it is before. */
export function ticksBetween(earlier: number, later: number): number {
  const forward = (((later - earlier) % TICK_COUNT) + TICK_COUNT) % TICK_COUNT
  return forward > TICK_COUNT / 2 ? forward - TICK_COUNT : forward
}

/** The epoch millisecond a tick began, taking the one nearest to `nearEpochMs`. */
export function epochOfTick(tick: number, nearEpochMs: number): number {
  const base = Math.floor(nearEpochMs / TICK_MS)
  return (base + ticksBetween(base % TICK_COUNT, tick)) * TICK_MS
}

/** The script a page runs to paint every `.code` block with the tick it paints in, on every animation frame. */
export function paintCodesScript(extra = ''): string {
  return `
const codeCells = [...document.querySelectorAll('.code')].map((block) => [...block.children])
function paintCodes() {
  const tick = Math.floor((performance.timeOrigin + performance.now()) / ${TICK_MS}) % ${TICK_COUNT}
  const gray = tick ^ (tick >> 1)
  for (const cells of codeCells) cells.forEach((cell, index) => { cell.style.background = (gray >> (${CODE_CELLS - 1} - index)) & 1 ? 'rgb(255, 255, 255)' : 'rgb(0, 0, 0)' })
  ${extra}
  requestAnimationFrame(paintCodes)
}
requestAnimationFrame(paintCodes)`
}

export function codeCellsHtml(): string {
  return Array.from({ length: CODE_CELLS }, () => '<div></div>').join('')
}
