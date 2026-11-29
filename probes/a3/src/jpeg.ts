import type { Rgb } from './codes.ts'
import jpeg from 'jpeg-js'

export function isJpeg(bytes: Uint8Array): boolean {
  return bytes[0] === 0xff && bytes[1] === 0xd8
}

export function isPng(bytes: Uint8Array): boolean {
  return bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
}

/** A JPEG's size from its start-of-frame marker, without decoding it. */
export function jpegSize(bytes: Uint8Array): { width: number; height: number } | undefined {
  if (!isJpeg(bytes)) return undefined
  let at = 2
  while (at + 9 < bytes.length) {
    if (bytes[at] !== 0xff) return undefined
    const marker = bytes[at + 1] ?? 0
    const length = ((bytes[at + 2] ?? 0) << 8) | (bytes[at + 3] ?? 0)
    const startOfFrame = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
    if (startOfFrame) return { height: ((bytes[at + 5] ?? 0) << 8) | (bytes[at + 6] ?? 0), width: ((bytes[at + 7] ?? 0) << 8) | (bytes[at + 8] ?? 0) }
    at += 2 + length
  }
  return undefined
}

/** Whether the JPEG's chroma is subsampled 4:2:0, read from its first component's sampling factors. */
export function jpegSampling(bytes: Uint8Array): string | undefined {
  if (!isJpeg(bytes)) return undefined
  let at = 2
  while (at + 12 < bytes.length) {
    if (bytes[at] !== 0xff) return undefined
    const marker = bytes[at + 1] ?? 0
    const length = ((bytes[at + 2] ?? 0) << 8) | (bytes[at + 3] ?? 0)
    if (marker >= 0xc0 && marker <= 0xc2) {
      const factors = bytes[at + 11] ?? 0
      return `${factors >> 4}x${factors & 15}`
    }
    at += 2 + length
  }
  return undefined
}

const blank: Rgb = { width: 1, height: 1, data: new Uint8Array([128, 128, 128]) }

/** The picture's pixels; a picture that cannot be decoded reads as one grey pixel, which no reading accepts. */
export function decodeJpeg(bytes: Uint8Array): Rgb {
  try {
    const image = jpeg.decode(bytes, { useTArray: true, formatAsRGBA: false, maxMemoryUsageInMB: 1024 })
    return { width: image.width, height: image.height, data: image.data }
  } catch {
    return blank
  }
}
