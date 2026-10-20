import path from 'node:path'
import type { RenameRule } from './schema.js'

const TOKEN = /\{([a-z0-9_]+)\}/g
const KNOWN = new Set(['stem', 'ext', 'name', 'index', 'size', 'mtime'])

export interface NamedFile {
  name: string
  absolute: string
  size: number
  mtimeMs: number
}

export interface NamePlan {
  from: string
  to: string
  absoluteFrom: string
  absoluteTo: string
}

export type PlanFailure = { ok: false; code: 'E_UNSUPPORTED' | 'E_DENIED'; explanation: string }

export type PlanResult = { ok: true; plan: NamePlan[] } | PlanFailure

function unknownTokens(text: string): string[] {
  const found: string[] = []
  for (const match of text.matchAll(TOKEN)) {
    const key = match[1]
    if (key && !KNOWN.has(key)) found.push(key)
  }
  return found
}

function splitName(filename: string): { stem: string; ext: string } {
  const ext = path.extname(filename)
  return { stem: filename.slice(0, filename.length - ext.length), ext }
}

function formatIndex(value: number, pad: number | undefined): string {
  const text = String(value)
  return pad ? text.padStart(pad, '0') : text
}

function ymd(ms: number): string {
  const date = new Date(ms)
  const year = date.getUTCFullYear().toString().padStart(4, '0')
  const month = (date.getUTCMonth() + 1).toString().padStart(2, '0')
  const day = date.getUTCDate().toString().padStart(2, '0')
  return `${year}${month}${day}`
}

function expand(text: string, vars: Record<string, string>): string | null {
  let unknown = false
  const rendered = text.replace(TOKEN, (whole, key: string) => {
    if (!Object.prototype.hasOwnProperty.call(vars, key)) {
      unknown = true
      return whole
    }
    return vars[key] ?? ''
  })
  return unknown ? null : rendered
}

function validName(name: string): boolean {
  if (name.length === 0 || name === '.' || name === '..') return false
  if (name.includes('/') || name.includes('\\') || name.includes('\0')) return false
  return Buffer.byteLength(name) <= 255
}

function rejectUnknown(texts: readonly string[]): PlanFailure | null {
  const unknown = texts.flatMap((text) => unknownTokens(text))
  if (unknown.length === 0) return null
  if (unknown.some((token) => token === 'date_taken' || token === 'resolution')) {
    return {
      ok: false,
      code: 'E_UNSUPPORTED',
      explanation: 'date_taken and resolution are not available; size and mtime are',
    }
  }
  return { ok: false, code: 'E_UNSUPPORTED', explanation: 'the rename rule uses an unknown token' }
}

/**
 * The model supplies one rule. This applies it to every direct child file.
 * Order is replace, then prefix, then suffix. A template is the whole name
 * and is not mixed with the other fields. `{index}` follows code-unit order.
 */
export function planRename(
  files: readonly NamedFile[],
  directory: string,
  rule: RenameRule,
  occupied: ReadonlySet<string>,
): PlanResult {
  const texts = [rule.template, rule.replacement, rule.prefix, rule.suffix].filter(
    (value): value is string => typeof value === 'string',
  )
  const unknown = rejectUnknown(texts)
  if (unknown) return unknown
  if (rule.template && (rule.pattern || rule.prefix !== undefined || rule.suffix !== undefined || rule.replacement !== undefined)) {
    return { ok: false, code: 'E_DENIED', explanation: 'a template is not combined with replace, prefix, or suffix' }
  }
  if (!rule.template && !rule.pattern && rule.prefix === undefined && rule.suffix === undefined) {
    return { ok: false, code: 'E_DENIED', explanation: 'the rename rule has no effect' }
  }
  if (rule.pattern && rule.replacement === undefined) {
    return { ok: false, code: 'E_DENIED', explanation: 'a pattern requires a replacement' }
  }
  if (rule.flags && !rule.pattern) {
    return { ok: false, code: 'E_DENIED', explanation: 'flags require a pattern' }
  }

  let expression: RegExp | null = null
  if (rule.pattern) {
    try {
      expression = new RegExp(rule.pattern, rule.flags ?? '')
    } catch {
      return { ok: false, code: 'E_UNSUPPORTED', explanation: 'the rename pattern is not a valid regular expression' }
    }
  }

  const sorted = [...files].sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
  const sources = new Set(sorted.map((file) => file.name))
  const start = rule.start ?? 1
  const plan: NamePlan[] = []
  const taken = new Set<string>()

  for (let offset = 0; offset < sorted.length; offset += 1) {
    const file = sorted[offset]!
    const parts = splitName(file.name)
    const vars: Record<string, string> = {
      stem: parts.stem,
      ext: parts.ext,
      name: file.name,
      index: formatIndex(start + offset, rule.pad),
      size: String(file.size),
      mtime: ymd(file.mtimeMs),
    }
    let next: string
    if (rule.template) {
      const rendered = expand(rule.template, vars)
      if (rendered === null) return { ok: false, code: 'E_UNSUPPORTED', explanation: 'the rename rule uses an unknown token' }
      next = rendered
    } else {
      let name = file.name
      if (expression && rule.replacement !== undefined) {
        const replacement = expand(rule.replacement, vars)
        if (replacement === null) {
          return { ok: false, code: 'E_UNSUPPORTED', explanation: 'the rename rule uses an unknown token' }
        }
        name = name.replace(expression, replacement)
      }
      const renamed = splitName(name)
      let stem = renamed.stem
      if (rule.prefix !== undefined) {
        const prefix = expand(rule.prefix, vars)
        if (prefix === null) return { ok: false, code: 'E_UNSUPPORTED', explanation: 'the rename rule uses an unknown token' }
        stem = `${prefix}${stem}`
      }
      if (rule.suffix !== undefined) {
        const suffix = expand(rule.suffix, vars)
        if (suffix === null) return { ok: false, code: 'E_UNSUPPORTED', explanation: 'the rename rule uses an unknown token' }
        stem = `${stem}${suffix}`
      }
      next = `${stem}${renamed.ext}`
    }
    if (!validName(next)) {
      return { ok: false, code: 'E_DENIED', explanation: 'a rename produced a name that is not a single path segment' }
    }
    if (taken.has(next) || (next !== file.name && occupied.has(next) && !sources.has(next))) {
      return { ok: false, code: 'E_DENIED', explanation: 'a rename would give two files the same name' }
    }
    taken.add(next)
    plan.push({
      from: file.name,
      to: next,
      absoluteFrom: file.absolute,
      absoluteTo: path.join(directory, next),
    })
  }
  return { ok: true, plan }
}
