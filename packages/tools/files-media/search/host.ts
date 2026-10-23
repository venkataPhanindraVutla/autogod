import { spawn } from 'node:child_process'
import type { Dirent } from 'node:fs'
import { readdir, readFile, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { extractDocumentText } from './documents.js'
import { fileExtension, type ListedFile } from './filters.js'
import { OUTSIDE_GRANT, isInsideAny, resolveGrantedRoots } from './grants.js'
import { parseRipgrep, ripgrepArgs, type ContentHit } from './ripgrep.js'
import type { FilesSearchArgs } from './schema.js'
import { currentPlatform, type HelperCall, type PlatformOs } from '../../../shared/src/platform/index.js'
import { LINUX_LIST_ORDER, locateArgs, parseNulPaths, unsupportedLinuxFilter, walkCommand } from './locate.js'
import { mdfindArgs, parseMdfind } from './spotlight.js'
import {
  everythingArgs,
  helperSearchParams,
  NO_WINDOWS_LIST_TOOL,
  parseWindowsPaths,
  unsupportedWindowsFilter,
  WINDOWS_LIST_LIMIT,
  WINDOWS_LIST_ORDER,
} from './windows.js'
import type { ErrorCode } from './deps.js'

export type { ContentHit } from './ripgrep.js'
export type { ListedFile } from './filters.js'

export interface HostError {
  code: ErrorCode
  explanation: string
}

export type HostValue<T> = { ok: true; value: T } | { ok: false; error: HostError; value?: T }

export interface SearchHost {
  listFiles(
    root: string,
    args: FilesSearchArgs,
    signal: AbortSignal | undefined,
    /** The grant's roots (ADR-0011), never the plan's. */
    roots: readonly string[],
  ): Promise<HostValue<ListedFile[]>>
  searchContent(
    root: string,
    files: readonly ListedFile[],
    content: string,
    signal: AbortSignal | undefined,
    granted: readonly string[],
  ): Promise<HostValue<ContentHit[]>>
}

export interface CommandResult {
  code: number | null
  stdout: string
  timedOut: boolean
  missing: boolean
  denied: boolean
  truncated: boolean
}

export interface CommandRunner {
  run(bin: string, args: readonly string[], signal: AbortSignal | undefined): Promise<CommandResult>
}

const MAX_STDOUT = 8_000_000
export const MAX_DOCUMENT_BYTES = 20_000_000

const READ_DENIED = 'files.search.query cannot read the root directory'
const NOT_FOUND = 'files.search.query cannot search a path that does not exist'
const UNREADABLE = 'files.search.query cannot read the search path'
const TOO_BIG = 'files.search.query will not read a document larger than 20MB'
const OUTPUT_TOO_BIG = 'files.search.query stopped because the tool output was too large'
const TIMED_OUT = 'files.search.query timed out'
const ABORTED = 'files.search.query was aborted before it finished'

function errno(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code
    if (typeof code === 'string') return code
  }
  return undefined
}

function ioError(error: unknown): HostError {
  const code = errno(error)
  if (code === 'EACCES' || code === 'EPERM') return { code: 'E_DENIED', explanation: READ_DENIED }
  if (code === 'ENOENT') return { code: 'E_UNSUPPORTED', explanation: NOT_FOUND }
  return { code: 'E_UNSUPPORTED', explanation: UNREADABLE }
}

function looksDenied(stderr: string): boolean {
  return /operation not permitted|permission denied|not permitted/i.test(stderr)
}

export function createProcessRunner(timeoutMs = 15_000): CommandRunner {
  return {
    run(bin, args, signal) {
      return new Promise((resolve) => {
        if (signal?.aborted) {
          resolve({ code: null, stdout: '', timedOut: true, missing: false, denied: false, truncated: false })
          return
        }
        let stdout = ''
        let stderr = ''
        let settled = false
        let timedOut = false
        let truncated = false
        let denied = false
        const child = spawn(bin, [...args], { shell: false, stdio: ['ignore', 'pipe', 'pipe'] })
        const timer = setTimeout(() => {
          timedOut = true
          child.kill('SIGKILL')
        }, timeoutMs)
        const onAbort = () => {
          timedOut = true
          child.kill('SIGKILL')
        }
        signal?.addEventListener('abort', onAbort, { once: true })
        const finish = (result: CommandResult) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          signal?.removeEventListener('abort', onAbort)
          resolve(result)
        }
        child.stdout.setEncoding('utf8')
        child.stderr.setEncoding('utf8')
        child.stdout.on('data', (chunk: string) => {
          if (truncated) return
          stdout += chunk
          if (stdout.length > MAX_STDOUT) {
            truncated = true
            stdout = ''
            child.kill('SIGKILL')
          }
        })
        child.stderr.on('data', (chunk: string) => {
          if (stderr.length >= 4096) return
          stderr += chunk.slice(0, 4096 - stderr.length)
          if (looksDenied(stderr)) denied = true
        })
        child.on('error', (error: NodeJS.ErrnoException) => {
          finish({
            code: null,
            stdout: '',
            timedOut: false,
            missing: error.code === 'ENOENT',
            denied: false,
            truncated: false,
          })
        })
        child.on('close', (code) => {
          const kept = truncated ? '' : stdout
          stderr = ''
          stdout = ''
          finish({ code, stdout: kept, timedOut, missing: false, denied, truncated })
        })
      })
    },
  }
}

export interface FixtureMeta {
  authors?: readonly string[]
  createdAt?: Date
  modifiedAt?: Date
}

export type ReadDirectory = (dir: string) => Promise<Dirent[]>
export type ReadDocument = (file: string) => Promise<Buffer>

export interface FixtureHostOptions {
  metadata?: ReadonlyMap<string, FixtureMeta>
  maxDocumentBytes?: number
  /** Every directory the fixture host lists. Tests record this so a symlink target cannot be readdir'd unnoticed. */
  readDirectory?: ReadDirectory
  readDocument?: ReadDocument
}

export function createFixtureHost(options: FixtureHostOptions = {}): SearchHost {
  const metadata = options.metadata ?? new Map<string, FixtureMeta>()
  const maxDocumentBytes = options.maxDocumentBytes ?? MAX_DOCUMENT_BYTES
  const readDirectory = options.readDirectory ?? ((dir: string) => readdir(dir, { withFileTypes: true }))
  const readDocument = options.readDocument ?? readFile
  return {
    async listFiles(root, args, signal, roots) {
      if (signal?.aborted) return { ok: false, error: { code: 'E_TIMEOUT', explanation: ABORTED } }
      const granted = await resolveGrantedRoots(roots)
      if (!granted.ok) return { ok: false, error: granted.error }
      if (!isInsideAny(root, granted.roots)) return { ok: false, error: { code: 'E_DENIED', explanation: OUTSIDE_GRANT } }
      const files: ListedFile[] = []
      const walked = await walk(root, root, files, metadata, signal, granted.roots, new Set(), readDirectory)
      if (walked) return { ok: false, error: walked }
      return { ok: true, value: files }
    },
    async searchContent(_root, files, content, signal, granted) {
      if (signal?.aborted) return { ok: false, error: { code: 'E_TIMEOUT', explanation: ABORTED } }
      if (files.some((file) => !isInsideAny(file.path, granted))) {
        return { ok: false, error: { code: 'E_DENIED', explanation: OUTSIDE_GRANT } }
      }
      if (files.some((file) => file.bytes > maxDocumentBytes)) {
        return { ok: false, error: { code: 'E_UNSUPPORTED', explanation: TOO_BIG } }
      }
      let pattern: RegExp
      try {
        pattern = new RegExp(content)
      } catch {
        return { ok: false, error: { code: 'E_UNSUPPORTED', explanation: 'files.search.query content query is not a valid pattern' } }
      }
      const hits: ContentHit[] = []
      let failed = 0
      for (const file of files) {
        if (signal?.aborted) return { ok: false, error: { code: 'E_TIMEOUT', explanation: ABORTED } }
        let bytes: Buffer
        try {
          bytes = await readDocument(file.path)
        } catch (error) {
          return { ok: false, error: ioError(error) }
        }
        let text: string | null
        try {
          text = extractDocumentText(fileExtension(file.path), bytes)
        } catch {
          failed += 1
          continue
        }
        if (text === null) continue
        const lines = text.split(/\r?\n/)
        for (let index = 0; index < lines.length; index += 1) {
          const line = lines[index] ?? ''
          pattern.lastIndex = 0
          if (!pattern.test(line)) continue
          hits.push({ path: file.path, line: index + 1, text: line })
        }
      }
      if (failed > 0) {
        return {
          ok: false,
          value: hits,
          error: {
            code: hits.length > 0 ? 'E_PARTIAL' : 'E_UNSUPPORTED',
            explanation:
              hits.length > 0
                ? 'files.search.query could not read every document'
                : 'files.search.query could not read a pdf or docx',
          },
        }
      }
      return { ok: true, value: hits }
    },
  }
}

/** Realpath the link before any readdir or read of its target. Outside targets are refused with no listing. */
async function symlinkTarget(
  root: string,
  link: string,
  out: ListedFile[],
  metadata: ReadonlyMap<string, FixtureMeta>,
  signal: AbortSignal | undefined,
  granted: readonly string[],
  seen: Set<string>,
  readDirectory: ReadDirectory,
): Promise<HostError | null> {
  let target: string
  try {
    target = await realpath(link)
  } catch (error) {
    const code = errno(error)
    if (code === 'ENOENT') return null
    return ioError(error)
  }
  if (!isInsideAny(target, granted)) return { code: 'E_DENIED', explanation: OUTSIDE_GRANT }
  let info
  try {
    info = await stat(target)
  } catch (error) {
    return ioError(error)
  }
  if (info.isDirectory()) return walk(root, target, out, metadata, signal, granted, seen, readDirectory)
  if (!info.isFile()) return null
  const relative = path.relative(root, link)
  const extra = metadata.get(relative)
  out.push({
    path: target,
    bytes: info.size,
    createdAt: (extra?.createdAt ?? info.birthtime).toISOString(),
    modifiedAt: (extra?.modifiedAt ?? info.mtime).toISOString(),
    authors: extra?.authors ? [...extra.authors] : [],
  })
  return null
}

async function walk(
  root: string,
  dir: string,
  out: ListedFile[],
  metadata: ReadonlyMap<string, FixtureMeta>,
  signal: AbortSignal | undefined,
  granted: readonly string[],
  seen: Set<string>,
  readDirectory: ReadDirectory,
): Promise<HostError | null> {
  if (signal?.aborted) return { code: 'E_TIMEOUT', explanation: ABORTED }
  let here: string
  try {
    here = await realpath(dir)
  } catch (error) {
    return ioError(error)
  }
  if (!isInsideAny(here, granted)) return { code: 'E_DENIED', explanation: OUTSIDE_GRANT }
  if (seen.has(here)) return null
  seen.add(here)
  let entries
  try {
    entries = await readDirectory(here)
  } catch (error) {
    return ioError(error)
  }
  for (const entry of entries) {
    const abs = path.join(here, entry.name)
    if (entry.isSymbolicLink()) {
      const escaped = await symlinkTarget(root, abs, out, metadata, signal, granted, seen, readDirectory)
      if (escaped) return escaped
      continue
    }
    if (entry.isDirectory()) {
      const nested = await walk(root, abs, out, metadata, signal, granted, seen, readDirectory)
      if (nested) return nested
      continue
    }
    if (!entry.isFile()) continue
    let info
    try {
      info = await stat(abs)
    } catch (error) {
      return ioError(error)
    }
    const relative = path.relative(root, abs)
    const extra = metadata.get(relative)
    out.push({
      path: abs,
      bytes: info.size,
      createdAt: (extra?.createdAt ?? info.birthtime).toISOString(),
      modifiedAt: (extra?.modifiedAt ?? info.mtime).toISOString(),
      authors: extra?.authors ? [...extra.authors] : [],
    })
  }
  return null
}

function commandError(bin: 'mdfind' | 'rg' | 'rga', result: CommandResult): HostError | null {
  if (result.timedOut) return { code: 'E_TIMEOUT', explanation: TIMED_OUT }
  if (result.truncated) return { code: 'E_PARTIAL', explanation: OUTPUT_TOO_BIG }
  if (result.missing) {
    if (bin === 'mdfind') return { code: 'E_UNSUPPORTED', explanation: 'mdfind is not available' }
    if (bin === 'rga') {
      return { code: 'E_UNSUPPORTED', explanation: 'rga is not available for pdf and docx content search' }
    }
    return { code: 'E_UNSUPPORTED', explanation: 'rg is not available for text content search' }
  }
  if (result.denied) return { code: 'E_DENIED', explanation: READ_DENIED }
  if (bin === 'mdfind' && result.code !== 0) {
    return { code: 'E_UNSUPPORTED', explanation: 'mdfind failed' }
  }
  if ((bin === 'rg' || bin === 'rga') && result.code !== 0 && result.code !== 1) {
    return { code: 'E_UNSUPPORTED', explanation: bin === 'rga' ? 'rga failed' : 'rg failed' }
  }
  return null
}

const BATCH = 100

interface Candidate {
  path: string
  authors: readonly string[]
}

type Lister = (root: string, args: FilesSearchArgs, runner: CommandRunner, signal: AbortSignal | undefined) => Promise<HostValue<Candidate[]>>

const listWithSpotlight: Lister = async (root, args, runner, signal) => {
  const result = await runner.run('mdfind', mdfindArgs(root, args), signal)
  const failure = commandError('mdfind', result)
  if (failure) return { ok: false, error: failure }
  return { ok: true, value: parseMdfind(result.stdout).map((file) => ({ path: file.path, authors: file.authors })) }
}

const NO_LIST_TOOL = 'files.search.query needs plocate, locate, fd or ripgrep to list files on Linux: none is installed'

/**
 * plocate, then locate, then a walk with fd or rg. A locate database can be stale or missing, so
 * a locate answer that is empty or failed is checked by a walk when one is installed; a walk's
 * answer is final. Candidates are only names: the host stats every one of them.
 */
const listOnLinux: Lister = async (root, args, runner, signal) => {
  const unsupported = unsupportedLinuxFilter(args)
  if (unsupported) return { ok: false, error: { code: 'E_UNSUPPORTED', explanation: unsupported } }
  let locateAnsweredEmpty = false
  for (const tool of LINUX_LIST_ORDER) {
    const walking = tool === 'fd' || tool === 'fdfind' || tool === 'rg'
    const command = tool === 'fd' || tool === 'fdfind' || tool === 'rg' ? walkCommand(tool, root) : { bin: tool, args: locateArgs(root) }
    const result = await runner.run(command.bin, command.args, signal)
    if (result.timedOut) return { ok: false, error: { code: 'E_TIMEOUT', explanation: TIMED_OUT } }
    if (result.truncated) return { ok: false, error: { code: 'E_PARTIAL', explanation: OUTPUT_TOO_BIG } }
    if (result.missing) continue
    if (result.denied) return { ok: false, error: { code: 'E_DENIED', explanation: READ_DENIED } }
    const paths = result.code === 0 ? parseNulPaths(result.stdout, root) : []
    if (!walking) {
      if (paths.length > 0) return { ok: true, value: paths.map((file) => ({ path: file, authors: [] })) }
      locateAnsweredEmpty ||= result.code === 0 || result.code === 1
      continue
    }
    if (result.code === 0 || result.code === 1) return { ok: true, value: paths.map((file) => ({ path: file, authors: [] })) }
    // A walker that failed (bad flag on an old version, say) hands over to the next tool.
  }
  if (locateAnsweredEmpty) return { ok: true, value: [] }
  return { ok: false, error: { code: 'E_UNSUPPORTED', explanation: NO_LIST_TOOL } }
}

/**
 * Windows: Everything's `es.exe`, then Windows Search through the helper, then `rg --files`. An
 * index answer that is empty or failed is checked by a walk when ripgrep is installed (an index can
 * be stale, off, or not cover the folder); a walk's answer is final. A source that is not there is
 * skipped; one that answers with more than the limit makes the whole call `E_PARTIAL`.
 */
function listOnWindows(helper: HelperCall | undefined): Lister {
  return async (root, args, runner, signal) => {
    const unsupported = unsupportedWindowsFilter(args)
    if (unsupported) return { ok: false, error: { code: 'E_UNSUPPORTED', explanation: unsupported } }
    let indexAnsweredEmpty = false
    const named = (paths: string[]): HostValue<Candidate[]> => {
      if (paths.length > WINDOWS_LIST_LIMIT) return { ok: false, error: { code: 'E_PARTIAL', explanation: OUTPUT_TOO_BIG } }
      return { ok: true, value: paths.map((file) => ({ path: file, authors: [] })) }
    }
    for (const tool of WINDOWS_LIST_ORDER) {
      if (tool === 'helper') {
        if (!helper) continue
        const reply = await helper('search.query', helperSearchParams(root, args), signal)
        if (!reply.ok) {
          if (reply.failure.code === 'E_TIMEOUT') return { ok: false, error: { code: 'E_TIMEOUT', explanation: TIMED_OUT } }
          if (reply.failure.code === 'E_DENIED') return { ok: false, error: { code: 'E_DENIED', explanation: READ_DENIED } }
          continue
        }
        const after = reply.after as { files?: unknown; truncated?: unknown } | null
        const files = Array.isArray(after?.files) ? (after.files as unknown[]).filter((entry): entry is string => typeof entry === 'string') : []
        if (after?.truncated === true) return { ok: false, error: { code: 'E_PARTIAL', explanation: OUTPUT_TOO_BIG } }
        const paths = parseWindowsPaths(files.join('\n'), root)
        if (paths.length > 0) return named(paths)
        indexAnsweredEmpty = true
        continue
      }
      const command = tool === 'es' ? { bin: 'es.exe', args: everythingArgs(root) } : walkCommand('rg', root)
      const result = await runner.run(command.bin, command.args, signal)
      if (result.timedOut) return { ok: false, error: { code: 'E_TIMEOUT', explanation: TIMED_OUT } }
      if (result.truncated) return { ok: false, error: { code: 'E_PARTIAL', explanation: OUTPUT_TOO_BIG } }
      if (result.missing) continue
      if (result.denied) return { ok: false, error: { code: 'E_DENIED', explanation: READ_DENIED } }
      const paths = result.code === 0 ? parseWindowsPaths(result.stdout, root) : []
      if (tool === 'es') {
        // Everything answers 0 with results; a stopped service or a missing IPC window is a non-zero exit.
        if (paths.length > 0) return named(paths)
        indexAnsweredEmpty ||= result.code === 0
        continue
      }
      if (result.code === 0 || result.code === 1) return named(paths)
    }
    if (indexAnsweredEmpty) return { ok: true, value: [] }
    return { ok: false, error: { code: 'E_UNSUPPORTED', explanation: NO_WINDOWS_LIST_TOOL } }
  }
}

function listerFor(os: PlatformOs, helper: HelperCall | undefined): Lister {
  if (os === 'darwin') return listWithSpotlight
  if (os === 'linux') return listOnLinux
  return listOnWindows(helper)
}

/**
 * Spotlight (macOS) or locate and fd (Linux) for the candidate list, then `rg` or `rga`. A missing
 * binary is `E_UNSUPPORTED`; document bytes are not parsed here.
 */
export function createCliHost(runner: CommandRunner, os: PlatformOs = currentPlatform().os, helper?: HelperCall): SearchHost {
  const lister = listerFor(os, helper)
  return {
    async listFiles(root, args, signal, roots) {
      const granted = await resolveGrantedRoots(roots)
      if (!granted.ok) return { ok: false, error: granted.error }
      if (!isInsideAny(root, granted.roots)) return { ok: false, error: { code: 'E_DENIED', explanation: OUTSIDE_GRANT } }
      const candidates = await lister(root, args, runner, signal)
      if (!candidates.ok) return candidates
      const files: ListedFile[] = []
      for (const parsed of candidates.value) {
        // mdfind paths and the root can disagree on symlink prefixes (/var vs
        // /private/var). Resolve first. A target outside the grant is refused.
        let resolved: string
        try {
          resolved = await realpath(parsed.path)
        } catch (error) {
          const code = errno(error)
          if (code === 'EACCES' || code === 'EPERM') return { ok: false, error: { code: 'E_DENIED', explanation: READ_DENIED } }
          continue
        }
        if (!isInsideAny(resolved, granted.roots)) {
          return { ok: false, error: { code: 'E_DENIED', explanation: OUTSIDE_GRANT } }
        }
        try {
          const info = await stat(resolved)
          // locate and the Windows indexes list directories too; Spotlight results stay as they were.
          if (os !== 'darwin' && !info.isFile()) continue
          files.push({
            path: resolved,
            bytes: info.size,
            createdAt: info.birthtime.toISOString(),
            modifiedAt: info.mtime.toISOString(),
            authors: parsed.authors,
          })
        } catch (error) {
          const code = errno(error)
          if (code === 'EACCES' || code === 'EPERM') return { ok: false, error: { code: 'E_DENIED', explanation: READ_DENIED } }
        }
      }
      return { ok: true, value: files }
    },
    async searchContent(_root, files, content, signal, granted) {
      if (files.some((file) => !isInsideAny(file.path, granted))) {
        return { ok: false, error: { code: 'E_DENIED', explanation: OUTSIDE_GRANT } }
      }
      if (files.some((file) => file.bytes > MAX_DOCUMENT_BYTES)) {
        return { ok: false, error: { code: 'E_UNSUPPORTED', explanation: TOO_BIG } }
      }
      const documents: string[] = []
      const text: string[] = []
      for (const file of files) {
        const extension = fileExtension(file.path)
        if (extension === 'pdf' || extension === 'docx') documents.push(file.path)
        else text.push(file.path)
      }
      const hits: ContentHit[] = []
      const documentsResult = await runSearch('rga', documents, content, runner, signal)
      if (!documentsResult.ok) return documentsResult
      hits.push(...documentsResult.value)
      const textResult = await runSearch('rg', text, content, runner, signal)
      if (!textResult.ok) return textResult
      hits.push(...textResult.value)
      return { ok: true, value: hits }
    },
  }
}

async function runSearch(
  bin: 'rg' | 'rga',
  files: readonly string[],
  content: string,
  runner: CommandRunner,
  signal: AbortSignal | undefined,
): Promise<HostValue<ContentHit[]>> {
  if (files.length === 0) return { ok: true, value: [] }
  const hits: ContentHit[] = []
  for (let index = 0; index < files.length; index += BATCH) {
    const slice = files.slice(index, index + BATCH)
    const result = await runner.run(bin, ripgrepArgs(content, slice), signal)
    const failure = commandError(bin, result)
    if (failure) return { ok: false, error: failure }
    hits.push(...parseRipgrep(result.stdout))
  }
  return { ok: true, value: hits }
}
