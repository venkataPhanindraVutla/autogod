import { chmod, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { ToolContext, ToolResultBody } from '@omnis/shared'
import { createHelperCall, currentPlatform, helperBinary, type HelperCall, type PlatformOs } from '@omnis/shared/platform'
import type { EnvArgs } from './schema.js'
import { confirmTier } from './gate.js'
import { handleId, openJournal } from './journal.js'
import { isErrno, resolveInside } from './paths.js'
import { applied, failed, finished, preview } from './result.js'

/**
 * `dev.env.set` with `target: "registry"` (ADR-0010 §7, T-401): the user's environment variables in
 * `HKCU\Environment`, read and written through the native helper's `env.user.read` and
 * `env.user.write`. The helper writes, reads the value back and tells running programs
 * (`WM_SETTINGCHANGE`); this module decides what may change and keeps the backup that undo restores.
 * Machine variables (`HKLM`) are never touched. `PATH` is changed only by `append`, never replaced
 * or cleared. The backup file holds the previous value, so it is mode 0600 like a profile backup.
 */
export interface RegistryDeps {
  os?: PlatformOs
  helper?: HelperCall
}

type Kind = 'string' | 'expandable'

interface Current {
  exists: boolean
  kind: Kind | 'other' | null
  value: string | null
}

const MAX_VALUE = 1024
const BACKUP = 'registry.json'
const NO_HELPER = 'the native helper is not configured: set OMNIS_NATIVE_HELPER to the Windows helper to edit the user environment'
const WINDOWS_ONLY = 'the user environment registry (HKCU\\Environment) exists on Windows only'

interface Backup {
  name: string
  existed: boolean
  value: string | null
  kind: Kind | null
}

export function isPathName(name: string): boolean {
  const upper = name.toUpperCase()
  return upper === 'PATH' || upper.endsWith('PATH')
}

/** A Windows drive path: `C:\tools\bin`. No quote, no list separator, no `..`, no control character. */
export function isWindowsPathEntry(value: string): boolean {
  if (!/^[A-Za-z]:\\/.test(value) || !path.win32.isAbsolute(value)) return false
  if (/["';<>|*?\u0000-\u001f]/.test(value)) return false
  return !value.split('\\').includes('..')
}

function printable(value: string): boolean {
  return !/[\u0000-\u001f]/.test(value)
}

function currentOf(after: unknown): Current | null {
  if (typeof after !== 'object' || after === null) return null
  const row = after as { exists?: unknown; kind?: unknown; value?: unknown }
  if (typeof row.exists !== 'boolean') return null
  const kind = row.kind === 'string' || row.kind === 'expandable' || row.kind === 'other' ? row.kind : null
  return { exists: row.exists, kind, value: typeof row.value === 'string' ? row.value : null }
}

export async function executeRegistryEnv(args: EnvArgs, ctx: ToolContext, deps: RegistryDeps = {}): Promise<ToolResultBody> {
  const os = deps.os ?? currentPlatform().os
  if (os !== 'win32') return failed(ctx.dryRun, 'E_UNSUPPORTED', WINDOWS_ONLY)
  const helper = deps.helper ?? ((): HelperCall | undefined => {
    const binary = helperBinary()
    return binary ? createHelperCall(binary) : undefined
  })()
  if (!helper) return failed(ctx.dryRun, 'E_UNSUPPORTED', NO_HELPER)
  // Registry edits stay at the base tier; a policy that is below it is refused as for a profile.
  const gate = confirmTier(ctx.dryRun, 1, 1, args.policy, [], { tier: 1 }, 'command policy refused the change')
  if (gate) return gate
  if (args.action === 'undo') return undo(args, ctx, helper)
  if (args.action === 'inspect') return inspect(args, ctx, helper)
  return mutate(args, ctx, helper)
}

async function readOne(helper: HelperCall, name: string, signal: AbortSignal | undefined): Promise<Current | ToolResultBody> {
  const reply = await helper('env.user.read', { name }, signal)
  if (!reply.ok) return failed(false, reply.failure.code, reply.failure.explanation)
  return currentOf(reply.after) ?? failed(false, 'E_UNSUPPORTED', 'the helper did not return the variable')
}

const isFailure = (value: Current | ToolResultBody): value is ToolResultBody => 'ok' in value

async function inspect(args: EnvArgs, ctx: ToolContext, helper: HelperCall): Promise<ToolResultBody> {
  if (!args.key) {
    const reply = await helper('env.user.read', {}, ctx.signal)
    if (!reply.ok) return failed(ctx.dryRun, reply.failure.code, reply.failure.explanation)
    const names = (reply.after as { names?: unknown } | null)?.names
    if (!Array.isArray(names)) return failed(ctx.dryRun, 'E_UNSUPPORTED', 'the helper did not return the variable names')
    const keys = names.filter((name): name is string => typeof name === 'string').sort((a, b) => a.localeCompare(b))
    return finished(ctx.dryRun, { keys, tier: 1 }, { keys, tier: 1 }, 'a read has nothing to undo')
  }
  const current = await readOne(helper, args.key, ctx.signal)
  if (isFailure(current)) return { ...current, dry_run: ctx.dryRun }
  // Values are reported only for PATH-style lists of folders; any other value may be a secret.
  const after: Record<string, unknown> = { key: args.key, exists: current.exists, kind: current.kind, tier: 1 }
  if (isPathName(args.key) && current.value !== null) after.entries = current.value.split(';').filter((entry) => entry !== '')
  return finished(ctx.dryRun, { key: args.key, tier: 1 }, after, 'a read has nothing to undo')
}

function planned(args: EnvArgs, current: Current): { value: string | null; kind: Kind } | 'unchanged' | ToolResultBody {
  const key = args.key as string
  const keptKind: Kind = current.kind === 'expandable' ? 'expandable' : 'string'
  if (current.exists && current.kind === 'other') return failed(false, 'E_UNSUPPORTED', 'the variable is not a text value and cannot be edited')
  if (args.action === 'clear') {
    if (key.toUpperCase() === 'PATH') return failed(false, 'E_DENIED', 'PATH is not cleared: append or undo a folder instead')
    return current.exists ? { value: null, kind: keptKind } : 'unchanged'
  }
  if (args.value === undefined) return failed(false, 'E_UNSUPPORTED', 'a variable name and value are required')
  if (args.value.length > MAX_VALUE || !printable(args.value)) return failed(false, 'E_DENIED', 'the value is not a single line of text')
  if (args.action === 'set') {
    if (isPathName(key)) return failed(false, 'E_DENIED', 'a PATH variable is changed with append, not replaced')
    return current.exists && current.value === args.value ? 'unchanged' : { value: args.value, kind: keptKind }
  }
  if (!isPathName(key)) return failed(false, 'E_UNSUPPORTED', 'append is only supported for PATH variables')
  if (!isWindowsPathEntry(args.value)) return failed(false, 'E_DENIED', 'the value is not a single absolute Windows folder path')
  const entries = (current.value ?? '').split(';').filter((entry) => entry !== '')
  if (entries.some((entry) => entry.toLowerCase() === (args.value as string).toLowerCase())) return 'unchanged'
  // Windows keeps the user Path as an expandable string; a new list starts that way too.
  return { value: [args.value, ...entries].join(';'), kind: current.exists ? keptKind : 'expandable' }
}

async function journalDir(args: EnvArgs, dryRun: boolean): Promise<string | ToolResultBody> {
  if (!args.journal_dir) return failed(dryRun, 'E_UNSUPPORTED', 'a mutation needs a journal directory')
  const resolved = await resolveInside(args.roots, args.journal_dir)
  if (!resolved) return failed(dryRun, 'E_DENIED', 'the journal directory is not inside a granted root', { tier: 3 })
  return resolved
}

async function mutate(args: EnvArgs, ctx: ToolContext, helper: HelperCall): Promise<ToolResultBody> {
  if (!args.key) return failed(ctx.dryRun, 'E_UNSUPPORTED', 'a variable name is required')
  const journal = await journalDir(args, ctx.dryRun)
  if (typeof journal !== 'string') return journal
  const current = await readOne(helper, args.key, ctx.signal)
  if (isFailure(current)) return { ...current, dry_run: ctx.dryRun }
  const plan = planned(args, current)
  const keys = { key: args.key, tier: 1 }
  if (plan === 'unchanged') return finished(ctx.dryRun, { ...keys, exists: current.exists }, { ...keys, exists: current.exists }, 'the variable already has that value')
  if ('ok' in plan) return { ...plan, dry_run: ctx.dryRun }
  const before = { ...keys, exists: current.exists }
  const after = { ...keys, exists: plan.value !== null, action: args.action }
  if (ctx.dryRun) return preview(before, after)
  const opened = await openJournal(journal, 'env')
  const backup: Backup = {
    name: args.key,
    existed: current.exists,
    value: current.value,
    kind: current.kind === 'expandable' || current.kind === 'string' ? current.kind : null,
  }
  const file = path.join(opened.directory, BACKUP)
  await writeFile(file, JSON.stringify(backup), { mode: 0o600 })
  await chmod(file, 0o600)
  const params: Record<string, string> = plan.value === null ? { name: args.key, delete: 'true' } : { name: args.key, value: plan.value, kind: plan.kind }
  const reply = await helper('env.user.write', params, ctx.signal)
  if (!reply.ok) return failed(false, reply.failure.code, reply.failure.explanation, before)
  return applied(before, after, opened.handle)
}

async function undo(args: EnvArgs, ctx: ToolContext, helper: HelperCall): Promise<ToolResultBody> {
  if (!args.undo_handle) return failed(ctx.dryRun, 'E_UNSUPPORTED', 'an undo handle is required')
  const id = handleId('env', args.undo_handle)
  if (!id) return failed(ctx.dryRun, 'E_UNSUPPORTED', 'the undo handle is not from dev.env.set')
  const journal = await journalDir(args, ctx.dryRun)
  if (typeof journal !== 'string') return journal
  let backup: Backup
  try {
    backup = JSON.parse(await readFile(path.join(journal, id, BACKUP), 'utf8')) as Backup
  } catch (error) {
    if (isErrno(error, 'ENOENT') || error instanceof SyntaxError) return failed(ctx.dryRun, 'E_UNSUPPORTED', 'the undo handle does not match a journal snapshot')
    throw error
  }
  if (typeof backup.name !== 'string' || typeof backup.existed !== 'boolean') {
    return failed(ctx.dryRun, 'E_UNSUPPORTED', 'the undo handle does not match a journal snapshot')
  }
  if (ctx.dryRun) return preview({ undo_handle: args.undo_handle, tier: 1 }, { restored: true, tier: 1 })
  const params: Record<string, string> =
    backup.existed && backup.value !== null
      ? { name: backup.name, value: backup.value, kind: backup.kind ?? 'string' }
      : { name: backup.name, delete: 'true' }
  const reply = await helper('env.user.write', params, ctx.signal)
  if (!reply.ok) return failed(false, reply.failure.code, reply.failure.explanation)
  return finished(false, { undo_handle: args.undo_handle, tier: 1 }, { restored: true, tier: 1 }, 'the variable was restored from the backup')
}
