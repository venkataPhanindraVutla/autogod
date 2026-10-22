
/** Never echoes the value: a URL or label may carry a secret. */
export class ArgsError extends Error {
  constructor() {
    super('arguments do not match the schema')
    this.name = 'ArgsError'
  }
}

type Rec = Record<string, unknown>

const REF = /^e[0-9]+$/

function rec(input: unknown): Rec {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) throw new ArgsError()
  return input as Rec
}

function only(input: Rec, allowed: readonly string[]): void {
  for (const key of Object.keys(input)) if (!allowed.includes(key)) throw new ArgsError()
}

function str(input: Rec, key: string, required: boolean, max = 2048): string | undefined {
  const value = input[key]
  if (value === undefined) {
    if (required) throw new ArgsError()
    return undefined
  }
  if (typeof value !== 'string' || value.length === 0 || value.length > max || value.includes('\0')) throw new ArgsError()
  return value
}

function ref(input: Rec, required: boolean): string | undefined {
  const value = str(input, 'ref', required, 32)
  if (value !== undefined && !REF.test(value)) throw new ArgsError()
  return value
}

function httpUrl(input: Rec, key: string): string {
  const value = str(input, key, true)!
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    throw new ArgsError()
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new ArgsError()
  return value
}

/**
 * Declared page context. Required on every ref action so the policy engine
 * sees the page, the field and the button it is about to tier; the tool
 * then checks the live page against it (context.ts).
 */
export interface Declared {
  page_url: string
  field_purpose?: string
  action_label?: string
  /** ADR-0008: 'publish' raises the click to tier 3. Can only raise. */
  action_purpose?: string
}

const DECLARED = ['page_url', 'field_purpose', 'action_label', 'action_purpose'] as const

function declared(input: Rec): Declared {
  const out: Declared = { page_url: httpUrl(input, 'page_url') }
  const purpose = str(input, 'field_purpose', false, 256)
  const label = str(input, 'action_label', false, 256)
  if (purpose !== undefined) out.field_purpose = purpose
  if (label !== undefined) out.action_label = label
  const actionPurpose = str(input, 'action_purpose', false, 64)
  if (actionPurpose !== undefined) out.action_purpose = actionPurpose
  return out
}

export interface Typed<T> {
  parse(input: unknown): T
  toJSONSchema(): Record<string, unknown>
}

function schema<T>(parse: (input: unknown) => T, properties: Record<string, unknown>, required: string[]): Typed<T> {
  return {
    parse,
    toJSONSchema: () => ({ type: 'object', properties, required, additionalProperties: false }),
  }
}

const S = { type: 'string' }
const DECL_PROPS = { page_url: S, field_purpose: S, action_label: S, action_purpose: S }

export interface NavigateArgs { url: string }
export interface SnapshotArgs { credentials_available?: boolean }
export interface ExtractArgs { credentials_available?: boolean; max_chars?: number }
export interface ClickArgs extends Declared { ref: string }
export interface FillArgs extends Declared { ref: string; text: string }
export interface SelectArgs extends Declared { ref: string; values: string[] }
export interface HoverArgs { ref: string }
export interface ScrollArgs { ref?: string; dx: number; dy: number }
export interface UploadArgs extends Declared { ref: string; files: string[] }
export interface DownloadArgs extends Declared { ref: string; directory?: string }
export interface ScreenshotArgs { path: string; format: 'png' | 'pdf'; full_page: boolean; ref?: string }

function flag(r: Rec): { credentials_available?: boolean } {
  const v = r.credentials_available
  if (v === undefined) return {}
  if (typeof v !== 'boolean') throw new ArgsError()
  return { credentials_available: v }
}

export const navigateArgs = schema<NavigateArgs>(
  (input) => {
    const r = rec(input)
    only(r, ['url'])
    return { url: httpUrl(r, 'url') }
  },
  { url: S },
  ['url'],
)

export const snapshotArgs = schema<SnapshotArgs>(
  (input) => {
    const r = rec(input)
    only(r, ['credentials_available'])
    return flag(r)
  },
  { credentials_available: { type: 'boolean' } },
  [],
)

export const extractArgs = schema<ExtractArgs>(
  (input) => {
    const r = rec(input)
    only(r, ['credentials_available', 'max_chars'])
    const out: ExtractArgs = flag(r)
    const max = r.max_chars
    if (max !== undefined) {
      if (typeof max !== 'number' || !Number.isInteger(max) || max < 100 || max > 100_000) throw new ArgsError()
      out.max_chars = max
    }
    return out
  },
  { credentials_available: { type: 'boolean' }, max_chars: { type: 'integer' } },
  [],
)

export const clickArgs = schema<ClickArgs>(
  (input) => {
    const r = rec(input)
    only(r, ['ref', ...DECLARED])
    return { ref: ref(r, true)!, ...declared(r) }
  },
  { ref: S, ...DECL_PROPS },
  ['ref', 'page_url'],
)

export const fillArgs = schema<FillArgs>(
  (input) => {
    const r = rec(input)
    only(r, ['ref', 'text', ...DECLARED])
    const text = r.text
    if (typeof text !== 'string' || text.length > 10_000) throw new ArgsError()
    return { ref: ref(r, true)!, text, ...declared(r) }
  },
  { ref: S, text: S, ...DECL_PROPS },
  ['ref', 'text', 'page_url'],
)

export const selectArgs = schema<SelectArgs>(
  (input) => {
    const r = rec(input)
    only(r, ['ref', 'values', ...DECLARED])
    const values = r.values
    if (!Array.isArray(values) || values.length === 0 || values.length > 50) throw new ArgsError()
    if (!values.every((v) => typeof v === 'string' && v.length <= 512)) throw new ArgsError()
    return { ref: ref(r, true)!, values: values as string[], ...declared(r) }
  },
  { ref: S, values: { type: 'array', items: S }, ...DECL_PROPS },
  ['ref', 'values', 'page_url'],
)

export const hoverArgs = schema<HoverArgs>(
  (input) => {
    const r = rec(input)
    only(r, ['ref'])
    return { ref: ref(r, true)! }
  },
  { ref: S },
  ['ref'],
)

function delta(value: unknown): number {
  if (value === undefined) return 0
  if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > 100_000) throw new ArgsError()
  return value
}

export const scrollArgs = schema<ScrollArgs>(
  (input) => {
    const r = rec(input)
    only(r, ['ref', 'dx', 'dy'])
    const out: ScrollArgs = { dx: delta(r.dx), dy: delta(r.dy) }
    const target = ref(r, false)
    if (target !== undefined) out.ref = target
    else if (out.dx === 0 && out.dy === 0) throw new ArgsError()
    return out
  },
  { ref: S, dx: { type: 'number' }, dy: { type: 'number' } },
  [],
)

export const uploadArgs = schema<UploadArgs>(
  (input) => {
    const r = rec(input)
    only(r, ['ref', 'files', ...DECLARED])
    const files = r.files
    if (!Array.isArray(files) || files.length === 0 || files.length > 20) throw new ArgsError()
    if (!files.every((f) => typeof f === 'string' && f.length > 0 && f.length <= 1024 && !f.includes('\0'))) throw new ArgsError()
    return { ref: ref(r, true)!, files: files as string[], ...declared(r) }
  },
  { ref: S, files: { type: 'array', items: S }, ...DECL_PROPS },
  ['ref', 'files', 'page_url'],
)

export const downloadArgs = schema<DownloadArgs>(
  (input) => {
    const r = rec(input)
    only(r, ['ref', 'directory', ...DECLARED])
    const out: DownloadArgs = { ref: ref(r, true)!, ...declared(r) }
    const directory = str(r, 'directory', false, 1024)
    if (directory !== undefined) out.directory = directory
    return out
  },
  { ref: S, directory: S, ...DECL_PROPS },
  ['ref', 'page_url'],
)

export const screenshotArgs = schema<ScreenshotArgs>(
  (input) => {
    const r = rec(input)
    only(r, ['path', 'format', 'full_page', 'ref'])
    const target = str(r, 'path', true, 1024)!
    const format = r.format === undefined ? 'png' : r.format
    if (format !== 'png' && format !== 'pdf') throw new ArgsError()
    if (!target.toLowerCase().endsWith(`.${format}`)) throw new ArgsError()
    const full = r.full_page === undefined ? false : r.full_page
    if (typeof full !== 'boolean') throw new ArgsError()
    const out: ScreenshotArgs = { path: target, format, full_page: full }
    const element = ref(r, false)
    if (element !== undefined) out.ref = element
    return out
  },
  { path: S, format: { enum: ['png', 'pdf'] }, full_page: { type: 'boolean' }, ref: S },
  ['path'],
)
