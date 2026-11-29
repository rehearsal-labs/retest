import type { Capabilities } from './ffmpeg.ts'

export type Codec = 'vp9' | 'vp8' | 'h264'

export type CodecPlan = { name: string; codec: Codec; container: 'webm' | 'mp4'; extension: string; args: string[]; inBuild: boolean; why: string; encoder: 'playwright' | 'checking' }

/**
 * The output arguments for each way of encoding at `fps` and `width` by `height`. `vp9` is Playwright 1.65's own
 * recorder, with its bitrate rule; `vp9-600k` is the same with a lower ceiling, for long recordings under 20 MiB; `vp8`
 * is Retest's media process today (Playwright's older VP8 settings); `h264` is Retest's MP4 route. Every frame is
 * fitted into the size with its proportions kept, centred, as Retest's media process does, when the build has the
 * filters; otherwise padded and cropped from the top left, as Playwright's recorder does.
 */
export function codecPlans(capabilities: Capabilities, size: { width: number; height: number }, fps: number): CodecPlan[] {
  const { width, height } = size
  const fit = capabilities.has['filter scale'] === true && capabilities.has['filter pad'] === true
    ? `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:black`
    : `pad=${width}:${height}:0:0:gray,crop=${width}:${height}:0:0`
  const scale = Math.max(1, (width * height * fps) / (800 * 450 * 25))
  const threads = Math.min(8, Math.ceil(scale / 4))
  const tileColumns = Math.ceil(Math.log2(threads))
  const vp9 = (bitrate: string, qmax = '50'): string[] => ['-r', String(fps), '-vf', fit, '-c:v', 'libvpx-vp9', '-qmin', '0', '-qmax', qmax, '-crf', '8', '-deadline', 'realtime', '-cpu-used', '8', '-lag-in-frames', '0', '-b:v', bitrate, '-threads', String(threads), '-tile-columns', String(tileColumns), '-row-mt', '1', '-pix_fmt', 'yuv420p', '-f', 'webm']
  const vp8 = ['-r', String(fps), '-vf', fit, '-c:v', 'libvpx', '-qmin', '0', '-qmax', '50', '-crf', '8', '-deadline', 'realtime', '-speed', '8', '-b:v', '1M', '-threads', '1', '-pix_fmt', 'yuv420p', '-f', 'webm']
  const h264 = ['-r', String(fps), '-vf', fit, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p', '-f', 'mp4']
  const hasVp9 = capabilities.has['encoder libvpx-vp9'] === true && capabilities.has['muxer webm'] === true
  return [
    { name: 'vp9', codec: 'vp9', container: 'webm', extension: 'webm', args: vp9(`${Math.round(scale * 1000)}k`), inBuild: hasVp9, why: "Playwright 1.65's recorder settings", encoder: 'playwright' },
    { name: 'vp9-600k', codec: 'vp9', container: 'webm', extension: 'webm', args: vp9('600k'), inBuild: hasVp9, why: "Playwright's settings with a 600 kbit/s ceiling", encoder: 'playwright' },
    { name: 'vp9-600k-q63', codec: 'vp9', container: 'webm', extension: 'webm', args: vp9('600k', '63'), inBuild: hasVp9, why: 'a 600 kbit/s ceiling the encoder may reach by lowering quality further', encoder: 'playwright' },
    { name: 'vp8', codec: 'vp8', container: 'webm', extension: 'webm', args: vp8, inBuild: capabilities.has['encoder libvpx (VP8)'] === true && capabilities.has['muxer webm'] === true, why: "Retest's VP8 settings today", encoder: 'playwright' },
    { name: 'h264', codec: 'h264', container: 'mp4', extension: 'mp4', args: h264, inBuild: capabilities.has['encoder libx264'] === true && capabilities.has['muxer mp4'] === true, why: "Retest's MP4 settings today", encoder: 'playwright' },
    { name: 'h264-today', codec: 'h264', container: 'mp4', extension: 'mp4', args: h264, inBuild: true, why: "Retest's MP4 settings today, encoded by the checking ffmpeg for a size to compare with", encoder: 'checking' },
  ]
}
