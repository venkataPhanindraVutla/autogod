/**
 * Applied to traces and log lines before they are stored. The completion
 * returned to the caller is left intact; this only covers observability.
 * {{cred:name}} stays, because that reference is not a secret.
 */
const SENSITIVE_KEY =
  /^(password|passwd|secret|token|api_key|apikey|authorization|screenshot|file_body|filebody|image_base64|credentials)$/i

const REPLACEMENTS: ReadonlyArray<{ pattern: RegExp; replacement: string }> = [
  {
    pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    replacement: '[redacted]',
  },
  {
    pattern: /data:[a-z0-9.+-]+\/[a-z0-9.+-]+;base64,[a-z0-9+/=]+/gi,
    replacement: '[redacted]',
  },
  { pattern: /\bsk-[A-Za-z0-9_-]{8,}\b/g, replacement: '[redacted]' },
  { pattern: /\bAKIA[0-9A-Z]{16}\b/g, replacement: '[redacted]' },
  { pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, replacement: 'Bearer [redacted]' },
  { pattern: /\bgh[pousr]_[A-Za-z0-9_]{10,}\b/g, replacement: '[redacted]' },
  { pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, replacement: '[redacted]' },
]

function redactString(value: string): string {
  let next = value
  for (const { pattern, replacement } of REPLACEMENTS) {
    pattern.lastIndex = 0
    next = next.replace(pattern, replacement)
  }
  return next
}

export function redact(value: unknown): unknown {
  return walk(value, new WeakSet())
}

function walk(value: unknown, seen: WeakSet<object>): unknown {
  if (typeof value === 'string') return redactString(value)
  if (value === null || typeof value !== 'object') return value
  if (seen.has(value)) return '[redacted-cycle]'
  seen.add(value)
  if (Array.isArray(value)) return value.map((item) => walk(item, seen))
  const out: Record<string, unknown> = {}
  for (const [key, inner] of Object.entries(value)) {
    out[key] = SENSITIVE_KEY.test(key) ? '[redacted]' : walk(inner, seen)
  }
  return out
}
