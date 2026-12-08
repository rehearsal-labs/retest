import { extname } from 'node:path'

// What finding and starting the media programs differs in on Windows, decided once: a program is a file named with
// `.exe`, variable names are one name whatever their case, so `Path` is `PATH`, and programs expect the system
// folder's variable and name their temporary folder TEMP and TMP.
const windows = process.platform === 'win32'

/**
 * The value of a variable as the host reads it. A plain record copied from a Windows environment can hold `Path`
 * where a caller asks for `PATH`.
 *
 * @example hostVariable({ Path: 'C:\\Windows' }, 'PATH') // 'C:\\Windows' on Windows, undefined elsewhere
 */
export function hostVariable(env: Readonly<Record<string, string | undefined>>, name: string): string | undefined {
  if (!windows || env[name] !== undefined) return env[name]
  const upper = name.toUpperCase()
  const found = Object.keys(env).find((key) => key.toUpperCase() === upper)
  return found === undefined ? undefined : env[found]
}

/**
 * The file a program name is found as on PATH: the name itself, or on Windows the name with `.exe` when it has no
 * extension of its own.
 *
 * @example programFileName('ffmpeg') // 'ffmpeg.exe' on Windows, 'ffmpeg' elsewhere
 */
export function programFileName(name: string): string {
  return windows && extname(name) === '' ? `${name}.exe` : name
}

/** The variables the encoder starts with: where programs and temporary files are. */
export const encoderVariables: readonly string[] = windows ? ['PATH', 'SystemRoot', 'TEMP', 'TMP'] : ['PATH', 'TMPDIR']

