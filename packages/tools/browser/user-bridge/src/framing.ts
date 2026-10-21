/** Native messaging framing: 4-byte length (native byte order, little-endian on every supported OS) then UTF-8 JSON. */
export const MAX_FRAME_BYTES = 1_048_576

export class FrameError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'FrameError'
  }
}

export function encodeFrame(message: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(message), 'utf8')
  if (body.length > MAX_FRAME_BYTES) throw new FrameError('message is larger than 1 MB')
  const header = Buffer.alloc(4)
  header.writeUInt32LE(body.length, 0)
  return Buffer.concat([header, body])
}

/** Incremental decoder. Throws on an oversized length before buffering the body. */
export class FrameDecoder {
  private buffer: Buffer = Buffer.alloc(0)

  push(chunk: Buffer): unknown[] {
    this.buffer = Buffer.concat([this.buffer, chunk])
    const out: unknown[] = []
    while (this.buffer.length >= 4) {
      const length = this.buffer.readUInt32LE(0)
      if (length > MAX_FRAME_BYTES) throw new FrameError('message is larger than 1 MB')
      if (this.buffer.length < 4 + length) break
      const body = this.buffer.subarray(4, 4 + length)
      this.buffer = this.buffer.subarray(4 + length)
      try {
        out.push(JSON.parse(body.toString('utf8')))
      } catch {
        throw new FrameError('message is not valid JSON')
      }
    }
    return out
  }
}
