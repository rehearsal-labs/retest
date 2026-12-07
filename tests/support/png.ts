import type { DecodedPng } from '../../src/native/png.ts'
import { crc32, deflateSync } from 'node:zlib'

// PNG helpers for tests: an encoder, to make PNGs the product's decoder reads, and a count of colours, so a blank
// capture cannot pass for a picture.

const signature = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)
const typeByChannels: Readonly<Record<number, number>> = { 1: 0, 3: 2, 2: 4, 4: 6 }

/**
 * Encodes pixels as a PNG, each row unfiltered.
 *
 * @example encodePng(decodePng(capture))
 */
export function encodePng(image: DecodedPng): Uint8Array {
  const colourType = typeByChannels[image.channels]
  if (colourType === undefined) throw new RangeError(`A PNG pixel has 1 to 4 channels, not ${image.channels}.`)
  const stride = image.width * image.channels
  const raw = new Uint8Array(image.height * (stride + 1))
  for (let row = 0; row < image.height; row += 1) raw.set(image.pixels.subarray(row * stride, (row + 1) * stride), row * (stride + 1) + 1)
  const header = new Uint8Array(13)
  const headerView = new DataView(header.buffer)
  headerView.setUint32(0, image.width)
  headerView.setUint32(4, image.height)
  header.set([8, colourType, 0, 0, 0], 8)
  return Buffer.concat([signature, chunk('IHDR', header), chunk('IDAT', deflateSync(raw)), chunk('IEND', new Uint8Array(0))])
}

/**
 * How many distinct pixel values an image holds, counted up to `limit`, so a blank capture cannot pass for a picture.
 *
 * @example distinctColours(decodePng(capture)) // 4096
 */
export function distinctColours(image: DecodedPng, limit = 4096): number {
  const seen = new Set<string>()
  for (let index = 0; index < image.pixels.length && seen.size < limit; index += image.channels) seen.add(image.pixels.subarray(index, index + image.channels).join(','))
  return seen.size
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const head = new Uint8Array(8)
  const view = new DataView(head.buffer)
  view.setUint32(0, data.length)
  head.set(Buffer.from(type, 'ascii'), 4)
  const tail = new Uint8Array(4)
  new DataView(tail.buffer).setUint32(0, crc32(Buffer.concat([head.subarray(4), data])))
  return Buffer.concat([head, data, tail])
}
