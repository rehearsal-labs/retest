// A Matroska stream of JPEG frames, each in its own cluster at its own time in milliseconds: the input Playwright's own
// recorder gives its ffmpeg, written here so frames carry the probe's time stamps instead of Playwright's.

function vint(value: number): Buffer {
  let length = 1
  while (value >= 2 ** (7 * length) - 1) length += 1
  const buffer = Buffer.alloc(length)
  let rest = value
  for (let index = length - 1; index >= 0; index--) {
    buffer[index] = rest & 255
    rest = Math.floor(rest / 256)
  }
  buffer[0] = (buffer[0] ?? 0) | (1 << (8 - length))
  return buffer
}

function uint(value: number): Buffer {
  if (value === 0) return Buffer.from([0])
  const bytes: number[] = []
  let rest = value
  while (rest > 0) {
    bytes.unshift(rest & 255)
    rest = Math.floor(rest / 256)
  }
  return Buffer.from(bytes)
}

function element(id: string, payload: Buffer): Buffer {
  return Buffer.concat([Buffer.from(id, 'hex'), vint(payload.length), payload])
}

/** The stream's header: one video track of MJPEG, time stamps in milliseconds, a segment of unknown size. */
export function matroskaHeader(): Buffer {
  const ebml = element('1A45DFA3', Buffer.concat([
    element('4286', uint(1)),
    element('42F7', uint(1)),
    element('42F2', uint(4)),
    element('42F3', uint(8)),
    element('4282', Buffer.from('matroska')),
    element('4287', uint(4)),
    element('4285', uint(2)),
  ]))
  const info = element('1549A966', Buffer.concat([element('2AD7B1', uint(1_000_000)), element('4D80', Buffer.from('retest-probe')), element('5741', Buffer.from('retest-probe'))]))
  const track = element('AE', Buffer.concat([
    element('D7', uint(1)),
    element('73C5', uint(1)),
    element('83', uint(1)),
    element('9C', uint(0)),
    element('86', Buffer.from('V_MJPEG')),
    element('E0', Buffer.concat([element('B0', uint(1)), element('BA', uint(1))])),
  ]))
  return Buffer.concat([ebml, Buffer.from('18538067', 'hex'), Buffer.from('01FFFFFFFFFFFFFF', 'hex'), info, element('1654AE6B', track)])
}

/** One frame's cluster header; the frame's bytes follow it. */
export function matroskaCluster(timestampMs: number, frameLength: number): Buffer {
  const block = Buffer.concat([Buffer.from('A3', 'hex'), vint(4 + frameLength), vint(1), Buffer.from([0, 0]), Buffer.from([128])])
  const timestamp = element('E7', uint(Math.max(0, Math.round(timestampMs))))
  return Buffer.concat([Buffer.from('1F43B675', 'hex'), vint(timestamp.length + block.length + frameLength), timestamp, block])
}
