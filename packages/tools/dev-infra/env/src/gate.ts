import { stat } from 'node:fs/promises'
import path from 'node:path'
import type { Tier } from '@omnis/capability-spec'
import type { ToolResultBody } from '@omnis/shared'
import type { Policy } from './schema.js'
import { failed } from './result.js'
import { isErrno, resolveInside } from './paths.js'

/**
 * allowed_tier below the capability base is ignored as a ceiling and refused.
 * A missing policy approves only the base tier, so a raise still needs confirmation.
 */
export function confirmTier(
  dryRun: boolean,
  base: Tier,
  effective: Tier,
  policy: Policy | undefined,
  triggers: readonly string[],
  summary: Record<string, unknown>,
  raisedExplanation: string,
): ToolResultBody | null {
  if (policy && policy.allowed_tier < base) {
    return failed(dryRun, 'E_DENIED', 'allowed_tier cannot lower the capability tier', { ...summary, tier: effective })
  }
  const ceiling = policy?.allowed_tier ?? base
  const approved = new Set<string>(policy?.triggers ?? [])
  const missing = triggers.filter((trigger) => !approved.has(trigger))
  if (effective > ceiling || missing.length > 0) {
    return failed(dryRun, 'E_DENIED', raisedExplanation, summary)
  }
  return null
}

export async function place(
  roots: readonly string[],
  candidate: string,
  dryRun: boolean,
  base: Tier,
  policy: Policy | undefined,
): Promise<{ path: string; tier: Tier } | { result: ToolResultBody }> {
  if (candidate.includes('\0') || /[*?]/.test(candidate)) {
    return { result: failed(dryRun, 'E_UNSUPPORTED', 'glob paths are not expanded') }
  }
  const inside = await resolveInside(roots, candidate)
  if (inside) return { path: inside, tier: base }
  const denied = confirmTier(
    dryRun,
    base,
    3,
    policy,
    ['path_outside_root'],
    { tier: 3 },
    'command policy refused path_outside_root',
  )
  if (denied) return { result: denied }
  return { path: path.resolve(candidate), tier: 3 }
}

export async function ensureDir(resolved: string, dryRun: boolean): Promise<ToolResultBody | null> {
  try {
    const info = await stat(resolved)
    if (!info.isDirectory()) return failed(dryRun, 'E_UNSUPPORTED', 'cwd is not a directory')
    return null
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return failed(dryRun, 'E_UNSUPPORTED', 'cwd is not a directory')
    if (isErrno(error, 'EACCES') || isErrno(error, 'EPERM')) return failed(dryRun, 'E_DENIED', 'cwd could not be read')
    throw error
  }
}

export async function projectDir(
  roots: readonly string[],
  cwd: string,
  journalDir: string | undefined,
  dryRun: boolean,
  base: Tier,
  policy: Policy | undefined,
  needJournal: boolean,
): Promise<{ cwd: string; tier: Tier; journal: string | null } | { result: ToolResultBody }> {
  const placed = await place(roots, cwd, dryRun, base, policy)
  if ('result' in placed) return placed
  const dirError = await ensureDir(placed.path, dryRun)
  if (dirError) return { result: dirError }
  if (!needJournal) return { cwd: placed.path, tier: placed.tier, journal: null }
  if (!journalDir) return { result: failed(dryRun, 'E_UNSUPPORTED', 'a mutation needs a journal directory') }
  const journal = await resolveInside(roots, journalDir)
  if (!journal) return { result: failed(dryRun, 'E_DENIED', 'the journal directory is not inside a granted root', { tier: 3 }) }
  return { cwd: placed.path, tier: placed.tier, journal }
}
