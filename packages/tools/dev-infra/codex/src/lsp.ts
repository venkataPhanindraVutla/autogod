import { spawn } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import path from 'node:path'
import type { ErrorCode } from './deps.js'
import { utf16Offset, type RangeEdit } from './refactor-apply.js'

interface RpcMessage {
  jsonrpc?: string
  id?: number
  method?: string
  params?: unknown
  result?: unknown
  error?: { message?: string }
}

export interface LspTextEdit {
  range?: {
    start?: { line?: number; character?: number }
    end?: { line?: number; character?: number }
  }
  newText?: string
}

function encode(message: RpcMessage): Buffer {
  const payload = Buffer.from(JSON.stringify(message), 'utf8')
  return Buffer.concat([Buffer.from(`Content-Length: ${payload.length}\r\n\r\n`, 'utf8'), payload])
}

function takeFrames(buffer: Buffer<ArrayBufferLike>): { frames: RpcMessage[]; rest: Buffer<ArrayBufferLike> } {
  const frames: RpcMessage[] = []
  let rest = buffer
  while (rest.length > 0) {
    const headerEnd = rest.indexOf('\r\n\r\n')
    if (headerEnd < 0) break
    const header = rest.subarray(0, headerEnd).toString('utf8')
    const match = /Content-Length:\s*(\d+)/i.exec(header)
    if (!match) break
    const length = Number(match[1])
    const start = headerEnd + 4
    if (rest.length < start + length) break
    const body = rest.subarray(start, start + length).toString('utf8')
    rest = rest.subarray(start + length)
    try {
      frames.push(JSON.parse(body) as RpcMessage)
    } catch {
      // A non-JSON frame is ignored; the request timeout still applies.
    }
  }
  return { frames, rest }
}

const LANGUAGE: Record<string, string> = {
  ts: 'typescript',
  js: 'javascript',
  tsx: 'typescriptreact',
  jsx: 'javascriptreact',
  py: 'python',
  go: 'go',
  rs: 'rust',
}

export interface LspRenameInput {
  command: string
  args: string[]
  root: string
  relativeFile: string
  line: number
  character: number
  newName: string
  text: string
  language: string
  signal: AbortSignal | undefined
}

export async function lspRename(input: LspRenameInput): Promise<
  | { ok: true; edits: RangeEdit[] }
  | { ok: false; code: ErrorCode; explanation: string }
> {
  const child = spawn(input.command, input.args, {
    cwd: input.root,
    shell: false,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })
  let buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0)
  const pending = new Map<number, (message: RpcMessage) => void>()
  let nextId = 1
  const failure: { current: { code: ErrorCode; explanation: string } | null } = { current: null }

  const fail = (code: ErrorCode, explanation: string): void => {
    if (!failure.current) failure.current = { code, explanation }
    for (const [id, resolve] of pending) {
      pending.delete(id)
      resolve({ id, error: { message: explanation } })
    }
    child.kill('SIGKILL')
  }

  child.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') fail('E_UNSUPPORTED', 'the language server could not be started')
    else fail('E_UNSUPPORTED', 'the language server could not be started')
  })
  child.stdout?.on('data', (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk])
    const taken = takeFrames(buffer)
    buffer = taken.rest
    for (const frame of taken.frames) {
      if (typeof frame.id === 'number') pending.get(frame.id)?.(frame)
    }
  })
  input.signal?.addEventListener('abort', () => fail('E_TIMEOUT', 'the language server timed out'), { once: true })

  const request = (method: string, params: unknown): Promise<RpcMessage> =>
    new Promise((resolve, reject) => {
      if (failure.current) {
        reject(new Error('lsp-failed'))
        return
      }
      const id = nextId
      nextId += 1
      const timer = setTimeout(() => {
        pending.delete(id)
        fail('E_TIMEOUT', 'the language server timed out')
        reject(new Error('lsp-timeout'))
      }, 8_000)
      pending.set(id, (message) => {
        clearTimeout(timer)
        pending.delete(id)
        resolve(message)
      })
      child.stdin?.write(encode({ jsonrpc: '2.0', id, method, params }))
    })

  const notify = (method: string, params: unknown): void => {
    child.stdin?.write(encode({ jsonrpc: '2.0', method, params }))
  }

  try {
    const filePath = path.join(input.root, input.relativeFile)
    const uri = pathToFileURL(filePath).href
    const rootUri = pathToFileURL(input.root).href
    const init = await request('initialize', {
      processId: process.pid,
      rootUri,
      capabilities: {},
      workspaceFolders: [{ uri: rootUri, name: 'root' }],
    })
    if (init.error) return { ok: false, code: 'E_UNSUPPORTED', explanation: 'the language server could not be started' }
    notify('initialized', {})
    notify('textDocument/didOpen', {
      textDocument: {
        uri,
        languageId: LANGUAGE[input.language] ?? 'plaintext',
        version: 1,
        text: input.text,
      },
    })
    const renamed = await request('textDocument/rename', {
      textDocument: { uri },
      position: { line: input.line - 1, character: input.character - 1 },
      newName: input.newName,
    })
    if (renamed.error || renamed.result === null || renamed.result === undefined) {
      return { ok: false, code: 'E_UNSUPPORTED', explanation: 'the language server did not rename the symbol' }
    }
    const edits = editsFromWorkspace(renamed.result, input.root, new Map([[uri, input.text]]))
    if (!edits) return { ok: false, code: 'E_UNSUPPORTED', explanation: 'the language server did not rename the symbol' }
    await request('shutdown', null).catch(() => undefined)
    notify('exit', {})
    return { ok: true, edits }
  } catch {
    if (failure.current) return { ok: false, code: failure.current.code, explanation: failure.current.explanation }
    return { ok: false, code: 'E_UNSUPPORTED', explanation: 'the language server could not be started' }
  } finally {
    child.kill('SIGKILL')
  }
}

export function editsFromWorkspace(
  result: unknown,
  root: string,
  opened: ReadonlyMap<string, string>,
): RangeEdit[] | null {
  if (typeof result !== 'object' || result === null) return null
  const record = result as {
    changes?: Record<string, LspTextEdit[]>
    documentChanges?: unknown
  }
  const collected: { uri: string; edits: LspTextEdit[] }[] = []
  if (record.changes) {
    for (const [uri, edits] of Object.entries(record.changes)) collected.push({ uri, edits })
  }
  if (Array.isArray(record.documentChanges)) {
    for (const change of record.documentChanges) {
      if (typeof change !== 'object' || change === null) continue
      const textDocument = (change as { textDocument?: { uri?: string } }).textDocument
      const edits = (change as { edits?: LspTextEdit[] }).edits
      if (typeof textDocument?.uri === 'string' && Array.isArray(edits)) {
        collected.push({ uri: textDocument.uri, edits })
      }
    }
  }
  if (collected.length === 0) return null
  const ranges: RangeEdit[] = []
  for (const item of collected) {
    const text = opened.get(item.uri)
    if (text === undefined) return null
    let filePath: string
    try {
      filePath = fileFromUri(item.uri, root)
    } catch {
      return null
    }
    for (const edit of item.edits) {
      const startLine = edit.range?.start?.line
      const startChar = edit.range?.start?.character
      const endLine = edit.range?.end?.line
      const endChar = edit.range?.end?.character
      if (
        typeof startLine !== 'number' ||
        typeof startChar !== 'number' ||
        typeof endLine !== 'number' ||
        typeof endChar !== 'number' ||
        typeof edit.newText !== 'string'
      ) {
        return null
      }
      const start = utf16Offset(text, startLine, startChar)
      const end = utf16Offset(text, endLine, endChar)
      if (start === null || end === null) return null
      ranges.push({ path: filePath, start, end, kind: 'identifier' })
    }
  }
  return ranges
}

function fileFromUri(uri: string, root: string): string {
  if (!uri.startsWith('file://')) throw new Error('uri')
  const absolute = fileURLToPath(uri)
  const relative = path.relative(root, absolute)
  if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('uri')
  return path.join(root, relative)
}
