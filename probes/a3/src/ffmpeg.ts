import type { Rgb } from './codes.ts'
import { spawn } from 'node:child_process'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { epochNow } from './clock.ts'
import { matroskaCluster, matroskaHeader } from './matroska.ts'

/** Where Playwright keeps its browsers and its ffmpeg: `PLAYWRIGHT_BROWSERS_PATH`, or the platform's cache folder. */
export function playwrightRegistry(): string {
  const named = process.env['PLAYWRIGHT_BROWSERS_PATH']
  if (named !== undefined && named !== '' && named !== '0') return named
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Caches', 'ms-playwright')
  if (process.platform === 'win32') return join(process.env['LOCALAPPDATA'] ?? join(homedir(), 'AppData', 'Local'), 'ms-playwright')
  return join(process.env['XDG_CACHE_HOME'] ?? join(homedir(), '.cache'), 'ms-playwright')
}

const executableNames = ['ffmpeg-linux', 'ffmpeg-mac', 'ffmpeg-win64.exe']

/** Playwright's own ffmpeg, the newest revision in its registry. */
export function bundledFfmpeg(): { path: string; folder: string; bytes: number } {
  const registry = playwrightRegistry()
  const folders = readdirSync(registry).filter((name) => /^ffmpeg-\d+$/.test(name)).sort((left, right) => Number(right.split('-')[1]) - Number(left.split('-')[1]))
  for (const folder of folders) {
    for (const name of executableNames) {
      const path = join(registry, folder, name)
      if (existsSync(path)) return { path, folder, bytes: statSync(path).size }
    }
  }
  throw new Error(`Playwright's ffmpeg is not in ${registry}; it has ${readdirSync(registry).join(', ')}`)
}

/** An ffmpeg that is not Playwright's, used only to check what Playwright's wrote. */
export function checkingFfmpeg(): string {
  // ffmpeg-static is CommonJS and its exports are the path itself.
  const path = createRequire(import.meta.url)('ffmpeg-static') as string | null
  if (path === null) throw new Error('ffmpeg-static has no binary for this platform')
  return path
}

/** The environment an encoder is given: where programs and temporary files are, and nothing else. */
export function encoderEnvironment(): Record<string, string> {
  const keep = process.platform === 'win32' ? ['PATH', 'SystemRoot', 'TEMP', 'TMP'] : ['PATH', 'TMPDIR']
  const environment: Record<string, string> = {}
  for (const name of keep) {
    const value = process.env[name]
    if (value !== undefined) environment[name] = value
  }
  return environment
}

export type Ran = { code: number | null; stdout: Buffer; stderr: string; wallMs: number }

/** Runs a program to its end, with `input` on its standard input, collecting what it writes. */
export function run(path: string, args: readonly string[], input?: Uint8Array): Promise<Ran> {
  return new Promise((resolve, reject) => {
    const started = epochNow()
    const child = spawn(path, args, { env: encoderEnvironment(), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    const out: Buffer[] = []
    const err: Buffer[] = []
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk))
    child.stderr.on('data', (chunk: Buffer) => err.push(chunk))
    child.on('error', reject)
    child.stdin.on('error', () => undefined)
    child.on('close', (code) => resolve({ code, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString('utf8'), wallMs: Math.round(epochNow() - started) }))
    if (input !== undefined) child.stdin.end(input)
    else child.stdin.end()
  })
}

/** The names a listing of ffmpeg's prints after its dashed line: encoders, decoders, muxers, demuxers or filters. */
function listed(text: string): string[] {
  const lines = text.split(/\r?\n/)
  const start = lines.findIndex((line) => /^\s*-+\s*$/.test(line))
  return lines.slice(start + 1).flatMap((line) => {
    const parts = line.trim().split(/\s+/)
    return parts.length >= 2 && parts[1] !== undefined ? parts[1].split(',') : []
  })
}

export type Capabilities = {
  path: string
  folder: string
  bytes: number
  version: string
  configuration: string
  encoders: string[]
  decoders: string[]
  muxers: string[]
  demuxers: string[]
  filters: string[]
  has: Record<string, boolean>
}

/** What Playwright's ffmpeg says it can do, and the pieces a recorder needs, by name. */
export async function capabilities(): Promise<Capabilities> {
  const { path, folder, bytes } = bundledFfmpeg()
  const read = async (flag: string): Promise<string> => {
    const ran = await run(path, ['-hide_banner', flag])
    return ran.stdout.toString('utf8') + ran.stderr
  }
  const versionText = await read('-version')
  const configuration = /configuration:\s*(.*)/.exec(versionText)?.[1] ?? ''
  const [encoders, decoders, muxers, demuxers, filters] = await Promise.all(['-encoders', '-decoders', '-muxers', '-demuxers', '-filters'].map(async (flag) => listed(await read(flag))))
  const lists = { encoders: encoders ?? [], decoders: decoders ?? [], muxers: muxers ?? [], demuxers: demuxers ?? [], filters: filters ?? [] }
  const has = {
    'encoder libvpx (VP8)': lists.encoders.includes('libvpx'),
    'encoder libvpx-vp9': lists.encoders.includes('libvpx-vp9'),
    'encoder libx264': lists.encoders.includes('libx264'),
    'encoder mjpeg': lists.encoders.includes('mjpeg'),
    'decoder mjpeg': lists.decoders.includes('mjpeg'),
    'decoder png': lists.decoders.includes('png'),
    'muxer webm': lists.muxers.includes('webm'),
    'muxer mp4': lists.muxers.includes('mp4'),
    'muxer image2pipe': lists.muxers.includes('image2pipe'),
    'muxer mjpeg': lists.muxers.includes('mjpeg'),
    'muxer rawvideo': lists.muxers.includes('rawvideo'),
    'demuxer matroska': lists.demuxers.includes('matroska'),
    'demuxer image2pipe': lists.demuxers.includes('image2pipe'),
    'demuxer rawvideo': lists.demuxers.includes('rawvideo'),
    'filter scale': lists.filters.includes('scale'),
    'filter pad': lists.filters.includes('pad'),
    'filter crop': lists.filters.includes('crop'),
  }
  return { path, folder, bytes, version: versionText.split(/\r?\n/)[0] ?? '', configuration, ...lists, has }
}

export type TimedFrame = { readonly timestampMs: number; readonly bytes: Uint8Array }

export type Encoded = {
  ok: boolean
  code: number | null
  output: string
  bytes: number
  firstBytes: string
  wallMs: number
  userSeconds?: number
  systemSeconds?: number
  realSeconds?: number
  maxRssKiB?: number
  inputFrames: number
  args: string[]
  problem?: string
}

/**
 * Writes `frames` to Playwright's ffmpeg as one Matroska stream of JPEG frames at their own times, and lets it encode
 * them with `codecArgs` into `output`. `-benchmark` makes ffmpeg say the processor time it spent.
 */
export async function encode(options: { ffmpeg: string; frames: readonly TimedFrame[]; codecArgs: readonly string[]; output: string }): Promise<Encoded> {
  const args = ['-hide_banner', '-nostats', '-loglevel', 'info', '-benchmark', '-f', 'matroska', '-fpsprobesize', '0', '-probesize', '32', '-analyzeduration', '0', '-i', 'pipe:0', '-an', ...options.codecArgs, '-n', options.output]
  const started = epochNow()
  const child = spawn(options.ffmpeg, args, { env: encoderEnvironment(), stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true })
  const err: Buffer[] = []
  child.stderr.on('data', (chunk: Buffer) => err.push(chunk))
  const closed = new Promise<number | null>((resolve, reject) => {
    child.on('error', reject)
    child.on('close', (code) => resolve(code))
  })
  let writeProblem: string | undefined
  child.stdin.on('error', (error: Error) => {
    writeProblem = error.message
  })
  // A write waits for the pipe to drain, or for the pipe to close when the encoder ended early.
  const write = (chunk: Uint8Array): Promise<void> => new Promise((resolve) => {
    if (child.stdin.destroyed || writeProblem !== undefined) return resolve()
    if (child.stdin.write(chunk)) return resolve()
    const done = (): void => {
      child.stdin.off('drain', done)
      child.stdin.off('close', done)
      child.stdin.off('error', done)
      resolve()
    }
    child.stdin.once('drain', done)
    child.stdin.once('close', done)
    child.stdin.once('error', done)
  })
  await write(matroskaHeader())
  for (const frame of options.frames) {
    await write(matroskaCluster(frame.timestampMs, frame.bytes.length))
    await write(frame.bytes)
  }
  child.stdin.end()
  const code = await closed
  const wallMs = Math.round(epochNow() - started)
  const stderr = Buffer.concat(err).toString('utf8')
  const bench = /bench: utime=([\d.]+)s stime=([\d.]+)s rtime=([\d.]+)s/.exec(stderr)
  const rss = /bench: maxrss=(\d+)\s*KiB/i.exec(stderr)
  const bytes = existsSync(options.output) ? statSync(options.output).size : 0
  const firstBytes = bytes > 0 ? await firstHex(options.output) : ''
  const problemLines = stderr.split(/\r?\n/).filter((line) => /error|invalid|unknown|not found|could not|failed/i.test(line)).slice(0, 6)
  return {
    ok: code === 0 && bytes > 0,
    code,
    output: options.output,
    bytes,
    firstBytes,
    wallMs,
    ...(bench === null ? {} : { userSeconds: Number(bench[1]), systemSeconds: Number(bench[2]), realSeconds: Number(bench[3]) }),
    ...(rss === null ? {} : { maxRssKiB: Number(rss[1]) }),
    inputFrames: options.frames.length,
    args,
    ...(code === 0 ? {} : { problem: (problemLines.length > 0 ? problemLines : stderr.split(/\r?\n/).slice(-6)).join(' | ') }),
  }
}

async function firstHex(path: string): Promise<string> {
  const { open } = await import('node:fs/promises')
  const handle = await open(path, 'r')
  try {
    const buffer = Buffer.alloc(8)
    await handle.read(buffer, 0, 8, 0)
    return buffer.toString('hex')
  } finally {
    await handle.close()
  }
}

export type DecodedVideo = { frames: Rgb[]; ptsMs: number[]; codec: string; problem?: string }

/** Every frame of a video, decoded by the checking ffmpeg at `width` by `height`, with each frame's own time. */
export async function decodeVideo(options: { file: string; width: number; height: number }): Promise<DecodedVideo> {
  const ffmpeg = checkingFfmpeg()
  const ran = await run(ffmpeg, ['-hide_banner', '-nostats', '-v', 'info', '-i', options.file, '-vf', `scale=${options.width}:${options.height}:flags=area,showinfo`, '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'])
  const codec = /Video: (\w+)/.exec(ran.stderr)?.[1] ?? ''
  const ptsMs = [...ran.stderr.matchAll(/Parsed_showinfo[^\n]* pts_time:\s*(-?[\d.]+)/g)].map((match) => Math.round(Number(match[1]) * 1000))
  const size = options.width * options.height * 3
  const frames: Rgb[] = []
  for (let offset = 0; offset + size <= ran.stdout.byteLength; offset += size) frames.push({ width: options.width, height: options.height, data: new Uint8Array(ran.stdout.subarray(offset, offset + size)) })
  const problem = ran.code !== 0 ? `the checking ffmpeg ended with ${ran.code}: ${ran.stderr.split(/\r?\n/).slice(-4).join(' | ')}` : frames.length !== ptsMs.length ? `decoded ${frames.length} frames but read ${ptsMs.length} times` : undefined
  return { frames, ptsMs, codec, ...(problem === undefined ? {} : { problem }) }
}
