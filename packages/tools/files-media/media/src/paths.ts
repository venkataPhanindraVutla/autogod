import { stat } from 'node:fs/promises'
import path from 'node:path'
import { OmnisError } from '../../../../shared/src/index.js'
import { OUTSIDE_ROOT, confine } from '../../convert/src/roots.js'
import { outputState, requireDir, requireFile } from '../../convert/src/support.js'

/** Resolves a path through realpath and the granted roots, or refuses with E_DENIED. */
export async function confined(filePath: string, roots: readonly string[]): Promise<string> {
  const gate = await confine(filePath, roots)
  if (!gate.ok) throw new OmnisError('E_DENIED', OUTSIDE_ROOT)
  return gate.path
}

export async function requireReadableFile(filePath: string, roots: readonly string[]): Promise<void> {
  const state = await requireFile(filePath, roots)
  if (state === 'outside') throw new OmnisError('E_DENIED', OUTSIDE_ROOT)
  if (state !== 'ok') throw new OmnisError('E_DENIED', 'the input is not a readable file')
}

export async function requireWritableDir(dir: string, roots: readonly string[]): Promise<void> {
  const state = await requireDir(dir, roots)
  if (state === 'outside') throw new OmnisError('E_DENIED', OUTSIDE_ROOT)
  if (state !== 'ok') throw new OmnisError('E_DENIED', 'the output directory is not writable')
}

/**
 * The output rule for every media write: an existing file is replaced only with `overwrite: true`
 * (the caller's journal then keeps a versioned copy). Without the flag an existing file, or one
 * that is the source itself, is refused and untouched.
 */
export async function checkOutput(dest: string, source: string, overwrite: boolean | undefined): Promise<boolean> {
  const state = await outputState(dest)
  if (state === 'blocked') throw new OmnisError('E_DENIED', 'the output path cannot be replaced')
  if (state === 'file' && overwrite !== true) {
    throw new OmnisError('E_DENIED', dest === source
      ? 'this would overwrite the source image: pass overwrite true to replace it (a versioned copy is kept)'
      : 'the output file already exists: pass overwrite true to replace it (a versioned copy is kept)')
  }
  return state === 'file'
}

/** `<name><suffix><ext>` beside the source, numbered (`-2`, `-3`) until the name is free. */
export async function freeSibling(source: string, suffix: string, ext: string): Promise<string> {
  const dir = path.dirname(source)
  const base = path.basename(source, path.extname(source))
  for (let n = 1; n < 1000; n += 1) {
    const candidate = path.join(dir, `${base}${suffix}${n === 1 ? '' : `-${n}`}${ext}`)
    try {
      await stat(candidate)
    } catch {
      return candidate
    }
  }
  throw new OmnisError('E_DENIED', 'no free output name was found next to the source')
}
