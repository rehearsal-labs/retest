import type { FrameFormat } from './protocol.ts'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { errorMessage } from '../protocol/failures.ts'
import { mediaEnvironment } from './client.ts'

// Playwright's own ffmpeg, as the recorder in Retest's own process uses it (decisions D37 and D39 of the round): where
// `npx playwright install` puts it, what it can do, how a recording is encoded with it and how a kept frame is fitted
// with it. Playwright's own recorder is never used: it would pass the whole environment and place frames by arrival.
// Every run of the program has only PATH, the temporary folder and a fixed locale as its environment, so no secret of
// the run reaches it.

/** Where Playwright's ffmpeg is, and the revision Playwright's own package names, or why it cannot be used. */
export type FoundFfmpeg = { readonly ok: true; readonly path: string; readonly revision: string } | { readonly ok: false; readonly message: string }

/** The program's name in Playwright's ffmpeg folder, by system, as Playwright's own registry names it. */
const programNames: Readonly<Record<string, string>> = { linux: 'ffmpeg-linux', darwin: 'ffmpeg-mac', win32: 'ffmpeg-win64.exe' }

/** How to install Playwright's ffmpeg: Playwright's installer puts it beside every browser it installs. */
export const playwrightFfmpegFix = 'Run npx retest install chromium, which installs ffmpeg beside the browser.'

/**
 * Finds Playwright's ffmpeg: the revision `playwright-core`'s browsers.json names, in Playwright's browser folder, which
 * is `PLAYWRIGHT_BROWSERS_PATH` when set (0 meaning the package's own folder), or the system's cache folder. Reads files
 * only and starts nothing.
 *
 * @example findPlaywrightFfmpeg(process.env) // { ok: true, path: '/home/node/.cache/ms-playwright/ffmpeg-1013/ffmpeg-linux', revision: '1013' }
 */
export function findPlaywrightFfmpeg(env: Readonly<Record<string, string | undefined>>): FoundFfmpeg {
  const core = playwrightCoreFolder()
  if (!core.ok) return core
  let revision: string | undefined
  try {
    revision = ffmpegRevision(JSON.parse(readFileSync(join(core.folder, 'browsers.json'), 'utf8')))
  } catch (error) {
    return { ok: false, message: `Retest could not read which ffmpeg Playwright uses from ${join(core.folder, 'browsers.json')}: ${errorMessage(error)}` }
  }
  if (revision === undefined) return { ok: false, message: `Playwright's browsers.json at ${core.folder} names no ffmpeg, so Retest has no encoder to record with.` }
  const program = programNames[process.platform]
  if (program === undefined) return { ok: false, message: `Playwright has no ffmpeg for ${process.platform}, so Retest cannot record here.` }
  const path = join(browsersFolder(env, core.folder), `ffmpeg-${revision}`, program)
  if (!existsSync(path)) return { ok: false, message: `Playwright's ffmpeg ${revision} is not at ${path}.` }
  return { ok: true, path, revision }
}

// The folder of the playwright-core package the installed playwright loads, found from playwright itself, as it may
// not be a dependency Retest can name directly.
function playwrightCoreFolder(): { readonly ok: true; readonly folder: string } | { readonly ok: false; readonly message: string } {
  try {
    const own = createRequire(import.meta.url)
    const playwright = own.resolve('playwright/package.json')
    return { ok: true, folder: dirname(createRequire(playwright).resolve('playwright-core/package.json')) }
  } catch (error) {
    return { ok: false, message: `Recording needs the playwright package, which could not be found: ${errorMessage(error)}` }
  }
}

function ffmpegRevision(read: unknown): string | undefined {
  if (typeof read !== 'object' || read === null || !('browsers' in read) || !Array.isArray(read.browsers)) return undefined
  for (const entry of read.browsers as unknown[]) {
    if (typeof entry !== 'object' || entry === null || !('name' in entry) || entry.name !== 'ffmpeg' || !('revision' in entry)) continue
    return typeof entry.revision === 'string' && /^\d+$/.test(entry.revision) ? entry.revision : undefined
  }
  return undefined
}

// Playwright's browser folder, as its own registry reads it.
function browsersFolder(env: Readonly<Record<string, string | undefined>>, coreFolder: string): string {
  const named = env['PLAYWRIGHT_BROWSERS_PATH']
  if (named === '0') return join(coreFolder, '.local-browsers')
  if (named !== undefined && named !== '') return isAbsolute(named) ? named : resolve(env['INIT_CWD'] ?? process.cwd(), named)
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Caches', 'ms-playwright')
  if (process.platform === 'win32') return join(env['LOCALAPPDATA'] ?? join(homedir(), 'AppData', 'Local'), 'ms-playwright')
  return join(env['XDG_CACHE_HOME'] ?? join(homedir(), '.cache'), 'ms-playwright')
}

/** How a run of ffmpeg ended, what it wrote to its output, and the lines of its error stream. */
export type FfmpegRun = { readonly code: number | null; readonly signal: NodeJS.Signals | null; readonly stdout: Buffer; readonly stderr: string; readonly problem?: string }

/**
 * Runs ffmpeg to its end with `input` on its standard input, within `timeoutMs`, after which it is killed. Its
 * environment is PATH, the temporary folder and a fixed locale only. Never throws: a program that cannot start says so
 * in `problem`.
 *
 * @example await runFfmpeg(path, ['-hide_banner', '-version'], undefined, 5000)
 */
export function runFfmpeg(path: string, args: readonly string[], input: Uint8Array | undefined, timeoutMs: number): Promise<FfmpegRun> {
  return new Promise((settle) => {
    const out: Buffer[] = []
    const err: Buffer[] = []
    let problem: string | undefined
    const child = spawn(path, args, { env: mediaEnvironment(process.env), stdio: 'pipe', windowsHide: true })
    const timer = setTimeout(() => {
      problem ??= `ffmpeg did not finish within ${timeoutMs} ms, so Retest stopped it.`
      child.kill('SIGKILL')
    }, Math.max(1, timeoutMs))
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk))
    child.stderr.on('data', (chunk: Buffer) => err.push(chunk))
    child.stdin.on('error', () => undefined)
    child.on('error', (error) => {
      problem ??= `ffmpeg at ${path} could not be started: ${error.message}`
    })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      const ran = { code, signal, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString('utf8') }
      settle(problem === undefined ? ran : { ...ran, problem })
    })
    if (input === undefined) child.stdin.end()
    else child.stdin.end(input)
  })
}

/** What Playwright's ffmpeg says it can do for a recording, or what it lacks. */
export type FfmpegProbe = { readonly ok: true; readonly version: string } | { readonly ok: false; readonly version?: string; readonly missing?: string; readonly message: string }

/**
 * Asks Playwright's ffmpeg whether it reads a Matroska stream of JPEG frames and writes VP9 in WebM and PNG pictures:
 * the route every recording, kept frame and fitted frame takes. Probe A3 found build 1013 has exactly these, and no
 * H.264, VP8, MP4 or JPEG encoder.
 *
 * @example await probeFfmpeg(path, 5000) // { ok: true, version: 'ffmpeg version n7.0.1-playwright-build-1013 …' }
 */
export async function probeFfmpeg(path: string, timeoutMs: number): Promise<FfmpegProbe> {
  const version = await runFfmpeg(path, ['-hide_banner', '-version'], undefined, timeoutMs)
  if (version.problem !== undefined || version.code !== 0) return { ok: false, message: version.problem ?? `ffmpeg at ${path} did not say its version: ${lastLines(version.stderr)}` }
  const named = (version.stdout.toString('utf8').split(/\r?\n/)[0] ?? '').trim()
  const lists = await Promise.all([['-encoders'], ['-decoders'], ['-formats']].map((flag) => runFfmpeg(path, ['-hide_banner', ...flag], undefined, timeoutMs)))
  const failed = lists.find((ran) => ran.problem !== undefined || ran.code !== 0)
  if (failed !== undefined) return { ok: false, version: named, message: failed.problem ?? `ffmpeg at ${path} did not list what it can do: ${lastLines(failed.stderr)}` }
  const [encoders, decoders, formats] = lists.map((ran) => ran.stdout.toString('utf8'))
  const needed: readonly [string, boolean][] = [
    ['the libvpx-vp9 encoder', listsName(encoders ?? '', 'libvpx-vp9')],
    ['the png encoder', listsName(encoders ?? '', 'png')],
    ['the mjpeg decoder', listsName(decoders ?? '', 'mjpeg')],
    ['the matroska demuxer', listsFormat(formats ?? '', 'matroska', 'D')],
    ['the webm muxer', listsFormat(formats ?? '', 'webm', 'E')],
  ]
  const missing = needed.filter(([, present]) => !present).map(([name]) => name)
  if (missing.length > 0) return { ok: false, version: named, missing: missing.join(', '), message: `Playwright's ffmpeg at ${path} lacks ${missing.join(', ')}, so it cannot record.` }
  return { ok: true, version: named }
}

// Whether ffmpeg's list of encoders or decoders, one per line after a dashed line, names `name`.
function listsName(text: string, name: string): boolean {
  return text.split(/\r?\n/).some((line) => line.trim().split(/\s+/)[1] === name)
}

// Whether ffmpeg's list of formats names `name` with the flag `flag`, D for reading and E for writing.
function listsFormat(text: string, name: string, flag: 'D' | 'E'): boolean {
  return text.split(/\r?\n/).some((line) => {
    const [flags = '', names = ''] = line.trim().split(/\s+/)
    return flags.includes(flag) && names.split(',').includes(name)
  })
}

function lastLines(text: string): string {
  return text.trim().split(/\r?\n/).slice(-3).join(' | ')
}

/** The highest bit rate of a recording: 600 kbit/s (decision D39). */
export const recordingBitrate = '600k'

/**
 * The arguments that encode a Matroska stream of JPEG frames on standard input, one frame per tick at `fps`, into VP9
 * in WebM at `output`, fitted into `width` by `height` with the frame's proportions kept and centred on black, as probe
 * A3 measured it. Never overwrites a file already there.
 *
 * @example recordingArguments({ width: 320, height: 240, fps: 10, output: '/run/artifacts/a/recording-1.webm.partial' })
 */
export function recordingArguments(options: { readonly width: number; readonly height: number; readonly fps: number; readonly output: string }): string[] {
  const { width, height, fps, output } = options
  const fit = `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:black`
  return [
    '-hide_banner', '-loglevel', 'error', '-nostats',
    '-f', 'matroska', '-fpsprobesize', '0', '-probesize', '32', '-analyzeduration', '0', '-i', 'pipe:0',
    '-an', '-r', String(fps), '-vf', fit,
    '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-cpu-used', '8', '-lag-in-frames', '0', '-b:v', recordingBitrate, '-row-mt', '1', '-pix_fmt', 'yuv420p',
    '-f', 'webm', '-n', output,
  ]
}

/** An image's size in pixels, read from its own header, or undefined when the bytes are not the format they say. */
export function imageSize(format: FrameFormat, bytes: Uint8Array): { readonly width: number; readonly height: number } | undefined {
  return format === 'png' ? pngSize(bytes) : jpegSize(bytes)
}

/** Whether the bytes begin as the format says: the PNG signature, or a JPEG's start of image. */
export function looksLike(format: FrameFormat, bytes: Uint8Array): boolean {
  if (format === 'png') return bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
  return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
}

function pngSize(bytes: Uint8Array): { readonly width: number; readonly height: number } | undefined {
  if (!looksLike('png', bytes) || bytes.length < 24) return undefined
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  return { width: view.getUint32(16), height: view.getUint32(20) }
}

// A JPEG's size, from its first start-of-frame segment of any coding: baseline, extended, progressive or lossless.
function jpegSize(bytes: Uint8Array): { readonly width: number; readonly height: number } | undefined {
  if (!looksLike('jpeg', bytes)) return undefined
  let at = 2
  while (at + 4 <= bytes.length) {
    if (bytes[at] !== 0xff) return undefined
    const marker = bytes[at + 1] ?? 0
    if (marker === 0xff) {
      at += 1
      continue
    }
    const length = ((bytes[at + 2] ?? 0) << 8) | (bytes[at + 3] ?? 0)
    // The image data or its end, with no frame header before it, or a segment too short to be one: no size.
    if (marker === 0xda || marker === 0xd9 || length < 2) return undefined
    const startOfFrame = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
    if (startOfFrame) {
      if (at + 9 > bytes.length) return undefined
      const height = ((bytes[at + 5] ?? 0) << 8) | (bytes[at + 6] ?? 0)
      const width = ((bytes[at + 7] ?? 0) << 8) | (bytes[at + 8] ?? 0)
      return width > 0 && height > 0 ? { width, height } : undefined
    }
    at += 2 + length
  }
  return undefined
}

/** A picture fitted within a size, as a PNG, or why there is none. */
export type Fitted = { readonly ok: true; readonly bytes: Buffer; readonly width: number; readonly height: number } | { readonly ok: false; readonly problem: string }

/**
 * Fits a JPEG within `maxWidth` by `maxHeight`, its proportions kept and never enlarged, as a PNG written by Playwright's
 * ffmpeg, which has no JPEG encoder and no image muxer that writes to a pipe: the PNG goes to a file of its own in the
 * system's temporary folder, is read back and removed.
 *
 * @example await fitJpeg(ffmpeg, jpeg, { maxWidth: 64, maxHeight: 48 }, 5000)
 */
export async function fitJpeg(ffmpeg: string, jpeg: Uint8Array, size: { readonly maxWidth: number; readonly maxHeight: number }, timeoutMs: number): Promise<Fitted> {
  const folder = await mkdtemp(join(tmpdir(), 'retest-fit-'))
  try {
    const output = join(folder, 'fitted.png')
    const scale = `scale='min(iw,${size.maxWidth})':'min(ih,${size.maxHeight})':force_original_aspect_ratio=decrease`
    const ran = await runFfmpeg(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'image2pipe', '-c:v', 'mjpeg', '-i', 'pipe:0', '-vf', scale, '-frames:v', '1', '-c:v', 'png', '-f', 'image2', '-n', output], jpeg, timeoutMs)
    if (ran.problem !== undefined || ran.code !== 0) return { ok: false, problem: ran.problem ?? `ffmpeg could not fit the frame: ${lastLines(ran.stderr)}` }
    const bytes = await readFile(output)
    const fitted = pngSize(bytes)
    if (fitted === undefined) return { ok: false, problem: 'ffmpeg wrote no PNG for the fitted frame.' }
    return { ok: true, bytes, ...fitted }
  } catch (error) {
    return { ok: false, problem: `The fitted frame could not be read back: ${errorMessage(error)}` }
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
}
