// A Matroska stream of JPEG frames, the input Playwright's own recorder gives its ffmpeg, written here so each frame
// carries the time of the tick Retest placed it on (probe A3, design point 4). One video track of MJPEG, time stamps in
// milliseconds, a segment of unknown size so the stream can be written as frames come; each frame is one cluster at
// its own time, holding one key frame.

// A Matroska variable-length integer: the length marker in the first byte, then the value, big-endian.
function variableInteger(value: number): Buffer {
  let length = 1
  while (value >= 2 ** (7 * length) - 1) length += 1
  const buffer = Buffer.alloc(length)
  let rest = value
  for (let index = length - 1; index >= 0; index--) {
    buffer[index] = rest % 256
    rest = Math.floor(rest / 256)
  }
  buffer[0] = (buffer[0] ?? 0) | (1 << (8 - length))
  return buffer
}

// An unsigned integer in as few big-endian bytes as it needs, one at least.
function unsigned(value: number): Buffer {
  if (value === 0) return Buffer.from([0])
  const bytes: number[] = []
  let rest = value
  while (rest > 0) {
    bytes.unshift(rest % 256)
    rest = Math.floor(rest / 256)
  }
  return Buffer.from(bytes)
}

function element(id: string, payload: Buffer): Buffer {
  return Buffer.concat([Buffer.from(id, 'hex'), variableInteger(payload.length), payload])
}

/**
 * The stream's header: the EBML head, a segment of unknown size, its information with time stamps in milliseconds, and
 * one video track of MJPEG frames.
 *
 * @example matroskaHeader().subarray(0, 4).toString('hex') // '1a45dfa3'
 */
export function matroskaHeader(): Buffer {
  const head = element('1A45DFA3', Buffer.concat([
    element('4286', unsigned(1)),
    element('42F7', unsigned(1)),
    element('42F2', unsigned(4)),
    element('42F3', unsigned(8)),
    element('4282', Buffer.from('matroska')),
    element('4287', unsigned(4)),
    element('4285', unsigned(2)),
  ]))
  const information = element('1549A966', Buffer.concat([element('2AD7B1', unsigned(1_000_000)), element('4D80', Buffer.from('retest')), element('5741', Buffer.from('retest'))]))
  const track = element('AE', Buffer.concat([
    element('D7', unsigned(1)),
    element('73C5', unsigned(1)),
    element('83', unsigned(1)),
    element('9C', unsigned(0)),
    element('86', Buffer.from('V_MJPEG')),
    element('E0', Buffer.concat([element('B0', unsigned(1)), element('BA', unsigned(1))])),
  ]))
  return Buffer.concat([head, Buffer.from('18538067', 'hex'), Buffer.from('01FFFFFFFFFFFFFF', 'hex'), information, element('1654AE6B', track)])
}

/**
 * One frame's cluster at `timestampMs`, up to its frame's bytes, which follow it: the cluster's time and one simple
 * block of track 1, a key frame at that time.
 *
 * @example Buffer.concat([matroskaCluster(100, jpeg.length), jpeg]) // the frame shown from 100 ms
 */
export function matroskaCluster(timestampMs: number, frameLength: number): Buffer {
  const block = Buffer.concat([Buffer.from('A3', 'hex'), variableInteger(4 + frameLength), variableInteger(1), Buffer.from([0, 0]), Buffer.from([128])])
  const timestamp = element('E7', unsigned(Math.max(0, Math.round(timestampMs))))
  return Buffer.concat([Buffer.from('1F43B675', 'hex'), variableInteger(timestamp.length + block.length + frameLength), timestamp, block])
}
