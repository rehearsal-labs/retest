import { constants } from 'node:fs'
import { access, realpath, stat } from 'node:fs/promises'
import { delimiter, isAbsolute, join, resolve, sep } from 'node:path'
import { hostVariable, programFileName } from '../../media/host.ts'

export type MediaEnvironment = Readonly<Record<string, string | undefined>>

/** An explicit name wins even when it is unusable. PATH lookup never substitutes for it. */
export async function findMediaTool(name: string, env: MediaEnvironment): Promise<string | undefined> {
  const named = name.includes('/') || name.includes(sep)
  const paths = named ? [resolve(name)] : (hostVariable(env, 'PATH') ?? '').split(delimiter).filter((part) => isAbsolute(part)).map((part) => join(part, programFileName(name)))
  for (const path of paths) {
    try {
      const found = await realpath(path)
      if (!(await stat(found)).isFile()) continue
      await access(found, constants.X_OK)
      return path
    } catch { continue }
  }
  return undefined
}

export function rustAtLeast(version: string, minimum: string): boolean {
  const match = /^(?:rustc |cargo )?(\d+)\.(\d+)\.(\d+)(?:\s|$)/.exec(version)
  const wanted = minimum.split('.').map(Number)
  if (match === null) return false
  for (let index = 0; index < 3; index++) {
    const got = Number(match[index + 1])
    const need = wanted[index] ?? 0
    if (got !== need) return got > need
  }
  return true
}
