import { isRootedPath } from '../../../../shared/src/platform/index.js'

/**
 * Zod is not a direct dependency: this package may depend only on the
 * workspace contract and shared. Capability metadata still goes through
 * CapabilitySchema. Arguments are rejected closed, and the error text never
 * echoes the value (a commit message or URL may be a secret).
 */
export class ArgsError extends Error {
  constructor() {
    super('arguments do not match the schema')
    this.name = 'ArgsError'
  }
}

function isRecord(input: unknown): input is Record<string, unknown> {
  return typeof input === 'object' && input !== null && !Array.isArray(input)
}

function keys(input: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(input)) {
    if (!allowed.includes(key)) throw new ArgsError()
  }
}

function hasNul(value: string): boolean {
  return value.includes('\0')
}

export function isBranch(value: string): boolean {
  if (value.length < 1 || value.length > 128) return false
  if (value === 'HEAD') return false
  // A leading '/' needs no test of its own: the character class below starts with a letter or digit.
  if (value.startsWith('-') || value.endsWith('/') || value.endsWith('.lock')) return false
  if (value.includes('..') || value.includes('//') || value.includes('@{')) return false
  if (/[*?\s\\]/.test(value)) return false
  return /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(value)
}

/** A configured remote name. A URL is rejected so push cannot target an ad-hoc host. */
export function isRemote(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value)
}

/**
 * `?` and `*` are rejected because the shell escalation matches them on the
 * raw command string, including inside quotes. Tokens never reach the shell.
 */
export function isCloneUrl(value: string): boolean {
  if (value.length < 1 || value.length > 512) return false
  if (value.startsWith('-')) return false
  if (/[*?\s'"$`\\;|&<>]/.test(value)) return false
  if (value.includes('..')) return false
  return /^(https:\/\/|ssh:\/\/|git:\/\/|git@|file:\/\/)/.test(value)
}

export function isSafeRelative(value: string): boolean {
  if (value.length < 1 || value.length > 512) return false
  if (value.startsWith('-') || isRootedPath(value)) return false
  if (value.includes('\0') || /[*?]/.test(value)) return false
  if (value.split('/').some((part) => part === '' || part === '.' || part === '..')) return false
  return true
}

function timeoutOf(value: unknown): number {
  if (value === undefined) return 30_000
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 600_000) throw new ArgsError()
  return value
}

function text(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 8_000 || hasNul(value)) throw new ArgsError()
  return value
}

function flag(value: unknown, fallback: boolean): boolean {
  if (value === undefined) return fallback
  if (typeof value !== 'boolean') throw new ArgsError()
  return value
}

export interface CloneArgs {
  action: 'init' | 'clone'
  path: string
  url?: string
  via: 'git' | 'gh'
  timeout_ms: number
}

export interface CommitArgs {
  action: 'status' | 'branch' | 'stage' | 'commit'
  repo: string
  paths?: string[]
  message?: string
  name?: string
  timeout_ms: number
}

export interface PushArgs {
  action: 'fetch' | 'pull' | 'push' | 'sync'
  repo: string
  remote: string
  branch: string
  force: boolean
  lease: boolean
  timeout_ms: number
}

export interface Replacement {
  path: string
  content: string
}

export interface ResolveArgs {
  repo: string
  paths: string[]
  rule: 'ours' | 'theirs' | 'manual'
  replacements?: Replacement[]
  test_runner: 'pnpm' | 'npm' | 'yarn' | 'pytest' | 'cargo' | 'go' | 'node'
  test_script?: string
  finalize: boolean
  timeout_ms: number
}

function relList(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0) throw new ArgsError()
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== 'string' || !isSafeRelative(item)) throw new ArgsError()
    out.push(item)
  }
  return out
}

export function parseClone(input: unknown): CloneArgs {
  if (!isRecord(input)) throw new ArgsError()
  keys(input, ['action', 'path', 'url', 'via', 'timeout_ms'])
  const action = input.action === 'init' || input.action === 'clone' ? input.action : null
  if (!action) throw new ArgsError()
  if (typeof input.path !== 'string' || input.path.length === 0 || hasNul(input.path)) throw new ArgsError()
  const via = input.via === undefined ? 'git' : input.via
  if (via !== 'git' && via !== 'gh') throw new ArgsError()
  if (via === 'gh' && action !== 'clone') throw new ArgsError()
  let url: string | undefined
  if (action === 'clone') {
    if (typeof input.url !== 'string' || !isCloneUrl(input.url)) throw new ArgsError()
    url = input.url
  } else if (input.url !== undefined) {
    throw new ArgsError()
  }
  return {
    action,
    path: input.path,
    url,
    via,
    timeout_ms: timeoutOf(input.timeout_ms),
  }
}

export function parseCommit(input: unknown): CommitArgs {
  if (!isRecord(input)) throw new ArgsError()
  keys(input, ['action', 'repo', 'paths', 'message', 'name', 'timeout_ms'])
  const action = input.action
  if (action !== 'status' && action !== 'branch' && action !== 'stage' && action !== 'commit') throw new ArgsError()
  if (typeof input.repo !== 'string' || input.repo.length === 0 || hasNul(input.repo)) throw new ArgsError()
  const args: CommitArgs = {
    action,
    repo: input.repo,
    timeout_ms: timeoutOf(input.timeout_ms),
  }
  if (action === 'stage') {
    args.paths = relList(input.paths)
    if (input.message !== undefined || input.name !== undefined) throw new ArgsError()
  } else if (action === 'commit') {
    args.message = text(input.message)
    if (input.paths !== undefined || input.name !== undefined) throw new ArgsError()
  } else if (action === 'branch') {
    if (typeof input.name !== 'string' || !isBranch(input.name)) throw new ArgsError()
    args.name = input.name
    if (input.paths !== undefined || input.message !== undefined) throw new ArgsError()
  } else if (input.paths !== undefined || input.message !== undefined || input.name !== undefined) {
    throw new ArgsError()
  }
  return args
}

export function parsePush(input: unknown): PushArgs {
  if (!isRecord(input)) throw new ArgsError()
  keys(input, ['action', 'repo', 'remote', 'branch', 'force', 'lease', 'timeout_ms'])
  const action = input.action
  if (action !== 'fetch' && action !== 'pull' && action !== 'push' && action !== 'sync') throw new ArgsError()
  if (typeof input.repo !== 'string' || input.repo.length === 0 || hasNul(input.repo)) throw new ArgsError()
  if (typeof input.remote !== 'string' || !isRemote(input.remote)) throw new ArgsError()
  if (typeof input.branch !== 'string' || !isBranch(input.branch)) throw new ArgsError()
  const force = flag(input.force, false)
  const lease = flag(input.lease, false)
  if ((force || lease) && action !== 'push') throw new ArgsError()
  return {
    action,
    repo: input.repo,
    remote: input.remote,
    branch: input.branch,
    force,
    lease,
    timeout_ms: timeoutOf(input.timeout_ms),
  }
}

const RUNNERS = ['pnpm', 'npm', 'yarn', 'pytest', 'cargo', 'go', 'node'] as const

export function parseResolve(input: unknown): ResolveArgs {
  if (!isRecord(input)) throw new ArgsError()
  keys(input, [
    'repo',
    'paths',
    'rule',
    'replacements',
    'test_runner',
    'test_script',
    'finalize',
    'timeout_ms',
  ])
  if (typeof input.repo !== 'string' || input.repo.length === 0 || hasNul(input.repo)) throw new ArgsError()
  const rule = input.rule === 'ours' || input.rule === 'theirs' || input.rule === 'manual' ? input.rule : null
  if (!rule) throw new ArgsError()
  if (typeof input.test_runner !== 'string' || !RUNNERS.includes(input.test_runner as (typeof RUNNERS)[number])) {
    throw new ArgsError()
  }
  let testScript: string | undefined
  if (input.test_script !== undefined) {
    if (typeof input.test_script !== 'string' || !/^[A-Za-z0-9:_./-]{1,64}$/.test(input.test_script)) throw new ArgsError()
    if (input.test_script.includes('..')) throw new ArgsError()
    testScript = input.test_script
  }
  let replacements: Replacement[] | undefined
  if (rule === 'manual') {
    if (!Array.isArray(input.replacements) || input.replacements.length === 0) throw new ArgsError()
    replacements = input.replacements.map((item) => {
      if (!isRecord(item)) throw new ArgsError()
      keys(item, ['path', 'content'])
      if (typeof item.path !== 'string' || !isSafeRelative(item.path)) throw new ArgsError()
      if (typeof item.content !== 'string' || hasNul(item.content) || item.content.length > 1_000_000) throw new ArgsError()
      return { path: item.path, content: item.content }
    })
  } else if (input.replacements !== undefined) {
    throw new ArgsError()
  }
  return {
    repo: input.repo,
    paths: relList(input.paths),
    rule,
    replacements,
    test_runner: input.test_runner as ResolveArgs['test_runner'],
    test_script: testScript,
    finalize: flag(input.finalize, false),
    timeout_ms: timeoutOf(input.timeout_ms),
  }
}

export function cloneJsonSchema(): Record<string, unknown> {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['action', 'path'],
    properties: {
      action: { enum: ['init', 'clone'] },
      path: { type: 'string', minLength: 1 },
      url: { type: 'string' },
      via: { enum: ['git', 'gh'] },
      timeout_ms: { type: 'integer' },
    },
  }
}

export function commitJsonSchema(): Record<string, unknown> {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['action', 'repo'],
    properties: {
      action: { enum: ['status', 'branch', 'stage', 'commit'] },
      repo: { type: 'string' },
      paths: { type: 'array', items: { type: 'string' } },
      message: { type: 'string' },
      name: { type: 'string' },
      timeout_ms: { type: 'integer' },
    },
  }
}

export function pushJsonSchema(): Record<string, unknown> {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['action', 'repo', 'remote', 'branch'],
    properties: {
      action: { enum: ['fetch', 'pull', 'push', 'sync'] },
      repo: { type: 'string' },
      remote: { type: 'string' },
      branch: { type: 'string' },
      force: { type: 'boolean' },
      lease: { type: 'boolean' },
      timeout_ms: { type: 'integer' },
    },
  }
}

export function resolveJsonSchema(): Record<string, unknown> {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['repo', 'paths', 'rule', 'test_runner'],
    properties: {
      repo: { type: 'string' },
      paths: { type: 'array', items: { type: 'string' } },
      rule: { enum: ['ours', 'theirs', 'manual'] },
      replacements: { type: 'array' },
      test_runner: { enum: ['pnpm', 'npm', 'yarn', 'pytest', 'cargo', 'go', 'node'] },
      test_script: { type: 'string' },
      finalize: { type: 'boolean' },
      timeout_ms: { type: 'integer' },
    },
  }
}

export interface PrCreateArgs {
  repo: string
  remote: string
  host?: string
  title: string
  body?: string
  base: string
  head: string
  draft: boolean
  timeout_ms: number
}

export interface PrViewArgs {
  repo: string
  remote: string
  host?: string
  number?: number
  head?: string
  timeout_ms: number
}

function hostOf(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !/^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?(:[0-9]{1,5})?$/.test(value)) throw new ArgsError()
  return value.toLowerCase()
}

function remoteOf(value: unknown): string {
  if (value === undefined) return 'origin'
  if (typeof value !== 'string' || !isRemote(value)) throw new ArgsError()
  return value
}

export function parsePrCreate(input: unknown): PrCreateArgs {
  if (!isRecord(input)) throw new ArgsError()
  keys(input, ['repo', 'remote', 'host', 'title', 'body', 'base', 'head', 'draft', 'timeout_ms'])
  if (typeof input.repo !== 'string' || input.repo.length === 0 || hasNul(input.repo)) throw new ArgsError()
  if (typeof input.title !== 'string' || input.title.length === 0 || input.title.length > 256) throw new ArgsError()
  if (hasNul(input.title) || /[\r\n]/.test(input.title)) throw new ArgsError()
  let body: string | undefined
  if (input.body !== undefined) {
    if (typeof input.body !== 'string' || input.body.length > 60_000 || hasNul(input.body)) throw new ArgsError()
    body = input.body
  }
  if (typeof input.base !== 'string' || !isBranch(input.base)) throw new ArgsError()
  if (typeof input.head !== 'string' || !isBranch(input.head)) throw new ArgsError()
  return {
    repo: input.repo,
    remote: remoteOf(input.remote),
    host: hostOf(input.host),
    title: input.title,
    body,
    base: input.base,
    head: input.head,
    draft: flag(input.draft, true),
    timeout_ms: timeoutOf(input.timeout_ms),
  }
}

export function parsePrView(input: unknown): PrViewArgs {
  if (!isRecord(input)) throw new ArgsError()
  keys(input, ['repo', 'remote', 'host', 'number', 'head', 'timeout_ms'])
  if (typeof input.repo !== 'string' || input.repo.length === 0 || hasNul(input.repo)) throw new ArgsError()
  if ((input.number === undefined) === (input.head === undefined)) throw new ArgsError()
  let num: number | undefined
  let head: string | undefined
  if (input.number !== undefined) {
    if (typeof input.number !== 'number' || !Number.isInteger(input.number) || input.number < 1) throw new ArgsError()
    num = input.number
  } else {
    if (typeof input.head !== 'string' || !isBranch(input.head)) throw new ArgsError()
    head = input.head
  }
  return {
    repo: input.repo,
    remote: remoteOf(input.remote),
    host: hostOf(input.host),
    number: num,
    head,
    timeout_ms: timeoutOf(input.timeout_ms),
  }
}

export function prCreateJsonSchema(): Record<string, unknown> {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['repo', 'title', 'base', 'head'],
    properties: {
      repo: { type: 'string' },
      remote: { type: 'string' },
      host: { type: 'string' },
      title: { type: 'string', minLength: 1, maxLength: 256 },
      body: { type: 'string' },
      base: { type: 'string' },
      head: { type: 'string' },
      draft: { type: 'boolean', default: true },
      timeout_ms: { type: 'integer' },
    },
  }
}

export function prViewJsonSchema(): Record<string, unknown> {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['repo'],
    oneOf: [{ required: ['number'] }, { required: ['head'] }],
    properties: {
      repo: { type: 'string' },
      remote: { type: 'string' },
      host: { type: 'string' },
      number: { type: 'integer', minimum: 1 },
      head: { type: 'string' },
      timeout_ms: { type: 'integer' },
    },
  }
}
