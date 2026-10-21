import { redact } from './deps.js'

const SENSITIVE_HEADER =
  /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|api-key|x-auth-token|x-access-token|authentication)$/i

const SENSITIVE_KEY = /^(password|passwd|secret|token|api_key|apikey|authorization|cookie|access_token|refresh_token)$/i

const MAX_DEPTH = 8
const MAX_KEYS = 50

export function redactHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [name, value] of Object.entries(headers)) {
    const key = name.toLowerCase()
    if (SENSITIVE_HEADER.test(key)) {
      out[key] = '[redacted]'
      continue
    }
    const redacted = redact(value)
    out[key] = typeof redacted === 'string' && redacted === value ? value : '[redacted]'
  }
  return out
}

export function publicUrl(url: URL): string {
  const copy = new URL(url.href)
  copy.username = ''
  copy.password = ''
  const next = new URLSearchParams()
  for (const [key, inner] of copy.searchParams) {
    const redacted = redact(inner)
    if (SENSITIVE_KEY.test(key) || redacted !== inner) next.set(key, '[redacted]')
    else next.set(key, inner)
  }
  const search = next.toString()
  copy.search = search
  const text = copy.toString()
  const redacted = redact(text)
  return typeof redacted === 'string' ? redacted : '[redacted]'
}

export function summarize(value: unknown, depth = 0): unknown {
  if (depth > MAX_DEPTH) return 'truncated'
  if (value === null) return 'null'
  if (Array.isArray(value)) {
    if (value.length === 0) return ['empty']
    return [summarize(value[0], depth + 1)]
  }
  switch (typeof value) {
    case 'string':
    case 'number':
    case 'boolean':
      return typeof value
    case 'object': {
      const out: Record<string, unknown> = {}
      const keys = Object.keys(value as Record<string, unknown>).slice(0, MAX_KEYS)
      for (const key of keys) {
        const redacted = redact(key)
        const safeKey = typeof redacted === 'string' && redacted === key && !SENSITIVE_KEY.test(key) ? key : '[redacted]'
        out[safeKey] = summarize((value as Record<string, unknown>)[key], depth + 1)
      }
      return out
    }
    default:
      return 'unknown'
  }
}

export function bodyShape(body: string | undefined): unknown {
  if (body === undefined || body.length === 0) return { kind: 'empty' }
  if (body.length > 1_000_000) return { kind: 'truncated', bytes: body.length }
  try {
    return { kind: 'json', schema: summarize(JSON.parse(body)) }
  } catch {
    return { kind: 'text', bytes: body.length }
  }
}
