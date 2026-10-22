import { chmod, readFile, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { ToolContext, ToolResultBody } from '@omnis/shared'
import { currentPlatform, type PlatformOs } from '@omnis/shared/platform'
import type { EnvArgs } from './schema.js'
import { confirmTier, grantedRoots, note, place } from './gate.js'
import { handleId, openJournal, readSnapshot, restoreSnapshot, writeSnapshot, type JournalEntry } from './journal.js'
import { isErrno, resolveInside } from './paths.js'
import { executeRegistryEnv, type RegistryDeps } from './registry.js'
import { failed, finished, preview, applied } from './result.js'

const BEGIN = '# >>> omnis env >>>'
const END = '# <<< omnis env <<<'
const PROFILES = new Set(['.zshrc', '.bashrc', '.bash_profile', '.zprofile', '.profile', '.zshenv', '.bash_login'])
const LITERAL = /^[A-Za-z0-9_./:+-]+$/
const SEGMENT = '[A-Za-z0-9_+-]+(?:\\.[A-Za-z0-9_+-]+)*'
/** What bash and zsh read in a profile: an absolute path with `/` separators on every OS (Git Bash too: `/c/tools`). */
const PATH_ENTRY = new RegExp(`^/${SEGMENT}(?:/${SEGMENT})*$`)
/** Windows profiles may also name a drive directly, with forward slashes: `C:/tools/bin`. */
const WINDOWS_DRIVE_ENTRY = new RegExp(`^[A-Za-z]:/${SEGMENT}(?:/${SEGMENT})*$`)

/** The profile is a bash or zsh file, so the separator is `/` everywhere; Windows adds the drive-letter spelling. */
export function isPathEntry(value: string, os: PlatformOs = currentPlatform().os): boolean {
  return PATH_ENTRY.test(value) || (os === 'win32' && WINDOWS_DRIVE_ENTRY.test(value))
}
const MAX_BYTES = 1_048_576

type Binding =
  | { key: string; kind: 'literal'; value: string }
  | { key: string; kind: 'path'; entries: string[] }

interface Located {
  head: string
  tail: string
  bindings: Binding[]
}

function pathKey(key: string): boolean {
  return key === 'PATH' || key.endsWith('PATH')
}

function parseLine(line: string): Binding | null {
  const literal = /^export ([A-Za-z_][A-Za-z0-9_]*)='([^']*)'$/.exec(line)
  if (literal) {
    const key = literal[1]!
    const value = literal[2]!
    if (!LITERAL.test(value)) return null
    return { key, kind: 'literal', value }
  }
  const quoted = /^export ([A-Za-z_][A-Za-z0-9_]*)="(.*)"$/.exec(line)
  if (!quoted) return null
  const key = quoted[1]!
  const body = quoted[2]!
  const suffix = `:\$${key}`
  if (!body.endsWith(suffix)) return null
  const entries = body.slice(0, -suffix.length).split(':')
  if (entries.length === 0 || entries.some((entry) => !isPathEntry(entry))) return null
  return { key, kind: 'path', entries }
}

function parseInner(inner: string): Binding[] | null {
  if (inner === '') return []
  const bindings: Binding[] = []
  const seen = new Set<string>()
  for (const line of inner.split('\n')) {
    const parsed = parseLine(line)
    if (!parsed || seen.has(parsed.key)) return null
    seen.add(parsed.key)
    bindings.push(parsed)
  }
  return bindings
}

function locate(source: string): Located | 'absent' | 'broken' {
  const start = source.indexOf(BEGIN)
  if (start < 0) return 'absent'
  if ((start !== 0 && source[start - 1] !== '\n') || source.indexOf(BEGIN, start + BEGIN.length) >= 0) return 'broken'
  const afterBegin = start + BEGIN.length
  if (source[afterBegin] !== '\n') return 'broken'
  const end = source.indexOf(END, afterBegin)
  if (end < 0 || source[end - 1] !== '\n') return 'broken'
  const afterEnd = end + END.length
  if (afterEnd !== source.length && source[afterEnd] !== '\n') return 'broken'
  if (source.indexOf(END, afterEnd) >= 0) return 'broken'
  const bindings = parseInner(source.slice(afterBegin + 1, end - 1))
  if (!bindings) return 'broken'
  return { head: source.slice(0, start), tail: source.slice(afterEnd), bindings }
}

function format(binding: Binding): string {
  if (binding.kind === 'literal') return `export ${binding.key}='${binding.value}'`
  return `export ${binding.key}="${binding.entries.join(':')}:$${binding.key}"`
}

function assemble(head: string, bindings: readonly Binding[], tail: string): string {
  if (bindings.length === 0) {
    if (head.endsWith('\n') && tail.startsWith('\n')) return head + tail.slice(1)
    return head + tail
  }
  const block = [BEGIN, ...bindings.map(format), END].join('\n')
  if (head === '' && tail === '') return `${block}\n`
  if (head === '') return tail.startsWith('\n') ? `${block}${tail}` : `${block}\n${tail}`
  const prefix = head.endsWith('\n') ? head : `${head}\n`
  if (tail === '') return `${prefix}${block}\n`
  return tail.startsWith('\n') ? `${prefix}${block}${tail}` : `${prefix}${block}\n${tail}`
}

function keysOf(bindings: readonly Binding[]): string[] {
  return bindings.map((binding) => binding.key).sort()
}

function decode(bytes: Buffer): string | null {
  if (bytes.length > MAX_BYTES) return null
  const text = bytes.toString('utf8')
  if (!Buffer.from(text, 'utf8').equals(bytes)) return null
  return text
}

async function readProfile(file: string): Promise<{ text: string; mode: number } | null | 'denied' | 'unsupported'> {
  try {
    const info = await stat(file)
    if (!info.isFile()) return 'unsupported'
    const bytes = await readFile(file)
    const text = decode(bytes)
    if (text === null) return 'unsupported'
    return { text, mode: info.mode }
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return null
    if (isErrno(error, 'EACCES') || isErrno(error, 'EPERM')) return 'denied'
    throw error
  }
}

function edit(bindings: readonly Binding[], args: EnvArgs, dryRun: boolean): Binding[] | 'unchanged' | ToolResultBody {
  const next: Binding[] = bindings.map((binding) =>
    binding.kind === 'path' ? { key: binding.key, kind: 'path', entries: [...binding.entries] } : { ...binding },
  )
  const index = next.findIndex((binding) => binding.key === args.key)
  if (args.action === 'clear') {
    if (!args.key) return failed(dryRun, 'E_UNSUPPORTED', 'a variable name is required')
    if (index < 0) return 'unchanged'
    next.splice(index, 1)
    return next
  }
  if (!args.key || args.value === undefined) return failed(dryRun, 'E_UNSUPPORTED', 'a variable name and value are required')
  if (args.action === 'set') {
    if (!LITERAL.test(args.value)) return failed(dryRun, 'E_DENIED', 'the value is not a single literal')
    const current = index >= 0 ? next[index] : undefined
    if (current?.kind === 'literal' && current.value === args.value) return 'unchanged'
    const literal: Binding = { key: args.key, kind: 'literal', value: args.value }
    if (index >= 0) next[index] = literal
    else next.push(literal)
    return next
  }
  if (!pathKey(args.key)) return failed(dryRun, 'E_UNSUPPORTED', 'append is only supported for PATH variables')
  if (!isPathEntry(args.value)) return failed(dryRun, 'E_DENIED', 'the value is not a single absolute path')
  const current = index >= 0 ? next[index] : undefined
  if (current?.kind === 'literal') return failed(dryRun, 'E_DENIED', 'PATH is a literal in the managed block')
  if (current?.kind === 'path' && current.entries.includes(args.value)) return 'unchanged'
  if (current?.kind === 'path') current.entries.unshift(args.value)
  else next.push({ key: args.key, kind: 'path', entries: [args.value] })
  return next
}

async function journalFor(args: EnvArgs, ctx: ToolContext): Promise<string | ToolResultBody> {
  const dryRun = ctx.dryRun
  if (!args.journal_dir) return failed(dryRun, 'E_UNSUPPORTED', 'a mutation needs a journal directory')
  const resolved = await resolveInside(grantedRoots(ctx), args.journal_dir)
  if (!resolved) {
    note(ctx, 3, ['path_outside_root'])
    return failed(dryRun, 'E_DENIED', 'the journal directory is not inside a granted root', { tier: 3 })
  }
  return resolved
}

export async function executeEnv(args: EnvArgs, ctx: ToolContext, registry?: RegistryDeps): Promise<ToolResultBody> {
  if (ctx.signal?.aborted) return failed(ctx.dryRun, 'E_DENIED', 'the call was aborted')
  if (args.target === 'registry') return executeRegistryEnv(args, ctx, registry)
  if (!args.profile) return failed(ctx.dryRun, 'E_UNSUPPORTED', 'a profile path is required')
  const placed = await place(ctx, args.profile, 1)
  if ('result' in placed) return placed.result
  if (!PROFILES.has(path.basename(placed.path))) {
    return failed(ctx.dryRun, 'E_UNSUPPORTED', 'only zsh and bash profile files can be edited')
  }
  const tierDenied = confirmTier(ctx, 1, placed.tier, placed.tier > 1 ? ['path_outside_root'] : [], { tier: placed.tier })
  if (tierDenied) return tierDenied
  if (args.action === 'inspect') return inspect(placed.path, args.key, ctx.dryRun, placed.tier)
  if (args.action === 'undo') return undo(args, ctx, placed.path)
  return mutate(args, ctx, placed.path, placed.tier)
}

async function inspect(file: string, key: string | undefined, dryRun: boolean, tier: number): Promise<ToolResultBody> {
  const current = await readProfile(file)
  if (current === 'denied') return failed(dryRun, 'E_DENIED', 'the profile could not be read')
  if (current === 'unsupported') return failed(dryRun, 'E_UNSUPPORTED', 'the profile is not a utf-8 text file')
  const located = current ? locate(current.text) : 'absent'
  if (located === 'broken') return failed(dryRun, 'E_DENIED', 'the managed block is not in a form this tool can edit')
  const keys = located === 'absent' ? [] : keysOf(located.bindings)
  const after: Record<string, unknown> = { keys, tier }
  if (key) {
    after.managed = keys.includes(key)
    after.process = process.env[key] !== undefined
  }
  return finished(dryRun, { keys, tier }, after, 'a read has nothing to undo')
}

async function mutate(args: EnvArgs, ctx: ToolContext, file: string, tier: number): Promise<ToolResultBody> {
  const journal = await journalFor(args, ctx)
  if (typeof journal !== 'string') return journal
  const current = await readProfile(file)
  if (current === 'denied') return failed(ctx.dryRun, 'E_DENIED', 'the profile could not be read')
  if (current === 'unsupported') return failed(ctx.dryRun, 'E_UNSUPPORTED', 'the profile is not a utf-8 text file')
  const located = current ? locate(current.text) : 'absent'
  if (located === 'broken') return failed(ctx.dryRun, 'E_DENIED', 'the managed block is not in a form this tool can edit')
  const bindings = located === 'absent' ? [] : located.bindings
  const edited = edit(bindings, args, ctx.dryRun)
  if (edited === 'unchanged') {
    return finished(ctx.dryRun, { keys: keysOf(bindings), tier }, { keys: keysOf(bindings), tier }, 'the managed value is already set')
  }
  if (!Array.isArray(edited)) return edited
  edited.sort((left, right) => left.key.localeCompare(right.key))
  const head = located === 'absent' ? (current?.text ?? '') : located.head
  const tail = located === 'absent' ? '' : located.tail
  const next = assemble(head, edited, tail)
  const before = { keys: keysOf(bindings), tier }
  const after = { keys: keysOf(edited), tier }
  if (ctx.dryRun) return preview(before, after)
  const opened = await openJournal(journal, 'env')
  const bytes = current ? Buffer.from(current.text, 'utf8') : null
  const mode = current ? current.mode & 0o777 : 0o644
  const entry: JournalEntry = { abs: file, absent: current === null, mode: current ? mode : null, kind: 'file' }
  await writeSnapshot(opened.directory, [entry], null, bytes ? new Map([['0', bytes]]) : new Map())
  try {
    await writeFile(file, next, { mode })
    await chmod(file, mode)
  } catch (error) {
    await restoreSnapshot({ entries: [entry], blobs: bytes ? new Map([['0', bytes]]) : new Map() }).catch(() => undefined)
    if (isErrno(error, 'EACCES') || isErrno(error, 'EPERM')) return failed(false, 'E_DENIED', 'the profile could not be written', before)
    throw error
  }
  return applied(before, after, opened.handle)
}

async function undo(args: EnvArgs, ctx: ToolContext, file: string): Promise<ToolResultBody> {
  if (!args.undo_handle) return failed(ctx.dryRun, 'E_UNSUPPORTED', 'an undo handle is required')
  const id = handleId('env', args.undo_handle)
  if (!id) return failed(ctx.dryRun, 'E_UNSUPPORTED', 'the undo handle is not from dev.env.set')
  const journal = await journalFor(args, ctx)
  if (typeof journal !== 'string') return journal
  const snapshot = await readSnapshot(path.join(journal, id))
  if (!snapshot || snapshot.entries.length !== 1) return failed(ctx.dryRun, 'E_UNSUPPORTED', 'the undo handle does not match a journal snapshot')
  const entry = snapshot.entries[0]!
  if (entry.abs !== file) return failed(ctx.dryRun, 'E_DENIED', 'the undo handle does not match the profile')
  const inside = await resolveInside(grantedRoots(ctx), entry.abs)
  if (!inside || inside !== entry.abs) return failed(ctx.dryRun, 'E_DENIED', 'path is not inside a granted root', { tier: 3 })
  if (ctx.dryRun) return preview({ undo_handle: args.undo_handle, tier: 1 }, { restored: true, tier: 1 })
  try {
    await restoreSnapshot(snapshot)
  } catch (error) {
    if (isErrno(error, 'EACCES') || isErrno(error, 'EPERM')) return failed(false, 'E_DENIED', 'the profile could not be restored')
    throw error
  }
  return finished(false, { undo_handle: args.undo_handle, tier: 1 }, { restored: true, tier: 1 }, 'the profile was restored from the backup')
}
