/**
 * Node's crypto exposes BLAKE2, not BLAKE3. The storage brief requires
 * BLAKE3 and forbids a new dependency, so the hash lives here.
 * The partial window is only a filter; duplicate identity is the full digest.
 */
const BLOCK = 64
const CHUNK = 1024

const IV = Uint32Array.from([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
])

const MSG_PERMUTATION = [2, 6, 3, 10, 7, 0, 4, 13, 1, 11, 12, 5, 9, 14, 15, 8] as const

const CHUNK_START = 1
const CHUNK_END = 2
const PARENT = 4
const ROOT = 8

interface Output {
  cv: Uint32Array
  block: Uint32Array
  counter: number
  blockLen: number
  flags: number
}

function rotr(value: number, bits: number): number {
  return ((value >>> bits) | (value << (32 - bits))) >>> 0
}

function g(state: Uint32Array, a: number, b: number, c: number, d: number, mx: number, my: number): void {
  state[a] = (state[a]! + state[b]! + mx) >>> 0
  state[d] = rotr(state[d]! ^ state[a]!, 16)
  state[c] = (state[c]! + state[d]!) >>> 0
  state[b] = rotr(state[b]! ^ state[c]!, 12)
  state[a] = (state[a]! + state[b]! + my) >>> 0
  state[d] = rotr(state[d]! ^ state[a]!, 8)
  state[c] = (state[c]! + state[d]!) >>> 0
  state[b] = rotr(state[b]! ^ state[c]!, 7)
}

function round(state: Uint32Array, m: Uint32Array): void {
  g(state, 0, 4, 8, 12, m[0]!, m[1]!)
  g(state, 1, 5, 9, 13, m[2]!, m[3]!)
  g(state, 2, 6, 10, 14, m[4]!, m[5]!)
  g(state, 3, 7, 11, 15, m[6]!, m[7]!)
  g(state, 0, 5, 10, 15, m[8]!, m[9]!)
  g(state, 1, 6, 11, 12, m[10]!, m[11]!)
  g(state, 2, 7, 8, 13, m[12]!, m[13]!)
  g(state, 3, 4, 9, 14, m[14]!, m[15]!)
}

function permute(message: Uint32Array): void {
  const prior = message.slice()
  for (let i = 0; i < 16; i += 1) message[i] = prior[MSG_PERMUTATION[i]!]!
}

function compress(cv: Uint32Array, block: Uint32Array, counter: number, blockLen: number, flags: number): Uint32Array {
  const state = new Uint32Array(16)
  state.set(cv)
  state[8] = IV[0]!
  state[9] = IV[1]!
  state[10] = IV[2]!
  state[11] = IV[3]!
  state[12] = counter >>> 0
  state[13] = Math.floor(counter / 4294967296) >>> 0
  state[14] = blockLen >>> 0
  state[15] = flags >>> 0
  const message = block.slice()
  for (let i = 0; i < 7; i += 1) {
    round(state, message)
    permute(message)
  }
  for (let i = 0; i < 8; i += 1) {
    state[i] = (state[i]! ^ state[i + 8]!) >>> 0
    state[i + 8] = (state[i + 8]! ^ cv[i]!) >>> 0
  }
  return state
}

function first8(state: Uint32Array): Uint32Array {
  const out = new Uint32Array(8)
  out.set(state.subarray(0, 8))
  return out
}

function wordsToBuffer(words: Uint32Array): Buffer {
  const out = Buffer.alloc(32)
  for (let i = 0; i < 8; i += 1) out.writeUInt32LE(words[i]!, i * 4)
  return out
}

function chainingValue(output: Output): Uint32Array {
  return first8(compress(output.cv, output.block, output.counter, output.blockLen, output.flags))
}

function rootBytes(output: Output): Buffer {
  return wordsToBuffer(first8(compress(output.cv, output.block, output.counter, output.blockLen, output.flags | ROOT)))
}

function parentOutput(left: Uint32Array, right: Uint32Array): Output {
  const block = new Uint32Array(16)
  block.set(left, 0)
  block.set(right, 8)
  return { cv: IV, block, counter: 0, blockLen: BLOCK, flags: PARENT }
}

function bytesToWords(block: Uint8Array): Uint32Array {
  const words = new Uint32Array(16)
  const view = new DataView(block.buffer, block.byteOffset, block.byteLength)
  for (let i = 0; i < 16; i += 1) words[i] = view.getUint32(i * 4, true)
  return words
}

class ChunkState {
  cv: Uint32Array
  readonly counter: number
  private readonly buf = new Uint8Array(BLOCK)
  private filled = 0
  private blocksDone = 0

  constructor(counter: number) {
    this.cv = IV.slice()
    this.counter = counter
  }

  len(): number {
    return this.blocksDone * BLOCK + this.filled
  }

  update(data: Uint8Array): void {
    let offset = 0
    while (offset < data.length) {
      if (this.filled === BLOCK) {
        const flags = this.blocksDone === 0 ? CHUNK_START : 0
        this.cv = first8(compress(this.cv, bytesToWords(this.buf), this.counter, BLOCK, flags))
        this.blocksDone += 1
        this.filled = 0
      }
      const room = BLOCK - this.filled
      const take = Math.min(room, data.length - offset)
      this.buf.set(data.subarray(offset, offset + take), this.filled)
      this.filled += take
      offset += take
    }
  }

  output(): Output {
    const blockBytes = new Uint8Array(BLOCK)
    blockBytes.set(this.buf.subarray(0, this.filled))
    const flags = (this.blocksDone === 0 ? CHUNK_START : 0) | CHUNK_END
    return {
      cv: this.cv,
      block: bytesToWords(blockBytes),
      counter: this.counter,
      blockLen: this.filled,
      flags,
    }
  }
}

/** Incremental BLAKE3. Callers can hash a file without holding it all. */
export class Blake3 {
  private readonly stack: Uint32Array[] = []
  private counter = 0
  private chunk = new ChunkState(0)

  update(data: Uint8Array): void {
    let offset = 0
    while (offset < data.length) {
      if (this.chunk.len() === CHUNK) {
        const cv = chainingValue(this.chunk.output())
        this.counter += 1
        this.pushCv(cv, this.counter)
        this.chunk = new ChunkState(this.counter)
      }
      const room = CHUNK - this.chunk.len()
      const take = Math.min(room, data.length - offset)
      this.chunk.update(data.subarray(offset, offset + take))
      offset += take
    }
  }

  private pushCv(cv: Uint32Array, totalChunks: number): void {
    let next = cv
    let total = totalChunks
    while (total % 2 === 0) {
      const left = this.stack.pop()
      if (!left) throw new Error('blake3 stack underflow')
      next = chainingValue(parentOutput(left, next))
      total = Math.floor(total / 2)
    }
    this.stack.push(next)
  }

  digest(): Buffer {
    if (this.stack.length === 0) return rootBytes(this.chunk.output())
    let output = this.chunk.output()
    for (let i = this.stack.length - 1; i >= 0; i -= 1) {
      output = parentOutput(this.stack[i]!, chainingValue(output))
    }
    return rootBytes(output)
  }
}

export function blake3Hex(data: Uint8Array): string {
  const hasher = new Blake3()
  hasher.update(data)
  return hasher.digest().toString('hex')
}

/** Prefix length for the middle stage. Full BLAKE3 still decides identity. */
export const PARTIAL_BYTES = 4096
