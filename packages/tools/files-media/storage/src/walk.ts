import { lstat, open, readdir } from 'node:fs/promises'
import path from 'node:path'
import { Blake3, PARTIAL_BYTES, blake3Hex } from './blake3.js'
import { isTrashPath } from './confine.js'

export interface ListedFile {
  abs: string
  rel: string
  bytes: number
}

export async function listFiles(startAbs: string, startRel: string): Promise<ListedFile[]> {
  const files: ListedFile[] = []
  await walk(startAbs, startRel, files)
  return files
}

async function walk(abs: string, rel: string, files: ListedFile[]): Promise<void> {
  if (isTrashPath(rel)) return
  const stat = await lstat(abs)
  if (stat.isSymbolicLink()) return
  if (stat.isFile()) {
    files.push({ abs, rel, bytes: stat.size })
    return
  }
  if (!stat.isDirectory()) return
  const names = await readdir(abs)
  for (const name of names) {
    const childAbs = path.join(abs, name)
    const childRel = rel === '.' ? name : `${rel}/${name}`
    await walk(childAbs, childRel, files)
  }
}

export async function hashPrefix(abs: string, bytes: number): Promise<string> {
  const handle = await open(abs, 'r')
  try {
    const buf = Buffer.alloc(bytes)
    const { bytesRead } = await handle.read(buf, 0, bytes, 0)
    return blake3Hex(buf.subarray(0, bytesRead))
  } finally {
    await handle.close()
  }
}

export async function hashFile(abs: string, signal: AbortSignal | undefined): Promise<string> {
  const handle = await open(abs, 'r')
  try {
    const hasher = new Blake3()
    const buf = Buffer.alloc(64 * 1024)
    let position = 0
    while (true) {
      if (signal?.aborted) throw Object.assign(new Error('aborted'), { code: 'ABORT' })
      const { bytesRead } = await handle.read(buf, 0, buf.length, position)
      if (bytesRead === 0) break
      hasher.update(buf.subarray(0, bytesRead))
      position += bytesRead
    }
    return hasher.digest().toString('hex')
  } finally {
    await handle.close()
  }
}

export { PARTIAL_BYTES }
