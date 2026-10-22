import { stat } from 'node:fs/promises'
import path from 'node:path'
import type { Tier } from '@omnis/capability-spec'
import { gateByGrant, type ToolContext, type ToolResultBody, type TriggerId } from '@omnis/shared'
import { failed } from './result.js'
import { isErrno, resolveInside } from './paths.js'

/** The roots the harness granted this call (ADR-0011). Never taken from the arguments. */
export function grantedRoots(ctx: ToolContext): readonly string[] {
  return ctx.grant?.roots ?? []
}

interface Computed {
  tier: Tier
  triggers: Set<TriggerId>
}

const computed = new WeakMap<ToolContext, Computed>()

/**
 * Records the tier and triggers this call computed, so a dry run can report them for the tier probe
 * (ADR-0011) wherever the call ends, including on a refusal that has nothing to do with the grant.
 */
export function note(ctx: ToolContext, tier: Tier, triggers: readonly TriggerId[]): void {
  const current = computed.get(ctx) ?? { tier: 0 as Tier, triggers: new Set<TriggerId>() }
  if (tier > current.tier) current.tier = tier
  for (const trigger of triggers) current.triggers.add(trigger)
  computed.set(ctx, current)
}

export function resetNotes(ctx: ToolContext): void {
  computed.delete(ctx)
}

export function computedFor(ctx: ToolContext, base: Tier): { tier: Tier; triggers: TriggerId[] } {
  const current = computed.get(ctx)
  return { tier: current && current.tier > base ? current.tier : base, triggers: current ? [...current.triggers] : [] }
}

/**
 * The tool rule for one raise: records what was computed and, on a live call, refuses when the grant does
 * not cover it. A dry run is never refused: it reports.
 */
export function confirmTier(
  ctx: ToolContext,
  base: Tier,
  effective: Tier,
  triggers: readonly TriggerId[],
  summary: Record<string, unknown>,
): ToolResultBody | null {
  const tier = effective > base ? effective : base
  note(ctx, tier, triggers)
  return gateByGrant(ctx.grant, { tier, triggers }, ctx.dryRun, summary)
}

export async function place(
  ctx: ToolContext,
  candidate: string,
  base: Tier,
): Promise<{ path: string; tier: Tier } | { result: ToolResultBody }> {
  if (candidate.includes('\0') || /[*?]/.test(candidate)) {
    return { result: failed(ctx.dryRun, 'E_UNSUPPORTED', 'glob paths are not expanded') }
  }
  const inside = await resolveInside(grantedRoots(ctx), candidate)
  if (inside) return { path: inside, tier: base }
  const denied = confirmTier(ctx, base, 3, ['path_outside_root'], { tier: 3 })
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
  ctx: ToolContext,
  cwd: string,
  journalDir: string | undefined,
  base: Tier,
  needJournal: boolean,
): Promise<{ cwd: string; tier: Tier; journal: string | null } | { result: ToolResultBody }> {
  const placed = await place(ctx, cwd, base)
  if ('result' in placed) return placed
  const dirError = await ensureDir(placed.path, ctx.dryRun)
  if (dirError) return { result: dirError }
  if (!needJournal) {
    // A journal outside the roots is refused when it is used; the probe still sees the raise it would be.
    if (journalDir && !(await resolveInside(grantedRoots(ctx), journalDir))) note(ctx, 3, ['path_outside_root'])
    return { cwd: placed.path, tier: placed.tier, journal: null }
  }
  if (!journalDir) return { result: failed(ctx.dryRun, 'E_UNSUPPORTED', 'a mutation needs a journal directory') }
  const journal = await resolveInside(grantedRoots(ctx), journalDir)
  if (!journal) {
    note(ctx, 3, ['path_outside_root'])
    return { result: failed(ctx.dryRun, 'E_DENIED', 'the journal directory is not inside a granted root', { tier: 3 }) }
  }
  return { cwd: placed.path, tier: placed.tier, journal }
}
