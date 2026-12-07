import type { Check } from '../doctor/checks.ts'
import type { LoadedConfig } from '../../config/loaded.ts'
import type { AppPixelRules } from '../../media/policy.ts'
import type { MediaEnvironment } from './media-tools.ts'
import { recordsApp } from '../../config/read-recording.ts'
import { findPlaywrightFfmpeg, playwrightFfmpegFix, probeFfmpeg } from '../../media/playwright-ffmpeg.ts'

// How long the doctor gives Playwright's ffmpeg to say what it can do.
const playwrightProbeMs = 10_000

/**
 * The recording check, only for a config that records an app; no target is captured. A recorded web page, simulator or
 * Mac app needs Playwright's own ffmpeg, which records it in Retest's own process.
 */
export async function checkMedia(config: LoadedConfig, env: MediaEnvironment): Promise<Check[]> {
  const recording = config.recording
  if (recording === undefined) return []
  const pixels = config.pixels ?? new Map<string, AppPixelRules>()
  const targets = [...config.apps].filter(([app]) => recordsApp(recording, app, pixels)).flatMap(([, loaded]) => [...loaded.targets.values()])
  return targets.length === 0 ? [] : [await playwrightFfmpegRow(env)]
}

/** Whether Playwright's ffmpeg is installed and can record what a recording needs. */
export async function playwrightFfmpegRow(env: MediaEnvironment): Promise<Check> {
  const found = findPlaywrightFfmpeg(env)
  if (!found.ok) return { group: 'media', subject: 'ffmpeg', ok: false, text: found.message, fix: playwrightFfmpegFix }
  const probed = await probeFfmpeg(found.path, playwrightProbeMs)
  if (!probed.ok) return { group: 'media', subject: 'ffmpeg', ok: false, text: probed.message, detail: found.path, fix: playwrightFfmpegFix }
  return { group: 'media', subject: 'ffmpeg', ok: true, text: `Playwright's ffmpeg ${found.revision} records the apps, in WebM with VP9.`, detail: found.path }
}
