import { z } from 'zod'
import { CredentialError } from './errors.js'

/**
 * `{{cred:name}}` as in ARCHITECTURE §6. The name is a label (`github`),
 * not the secret. Anything inside the braces that is not this token is
 * rejected without echoing it: the rejected text may be a pasted secret.
 */
export const CredentialNameSchema = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,127}$/)
export type CredentialName = z.infer<typeof CredentialNameSchema>

const TOKEN = /\{\{cred:([^}]*)\}\}/g

export function credentialReference(name: string): string {
  const parsed = CredentialNameSchema.safeParse(name)
  if (!parsed.success) {
    throw new CredentialError('E_DENIED', 'credential name is not a {{cred:name}} token')
  }
  return `{{cred:${parsed.data}}}`
}

/** Names referenced by one string. Malformed tokens throw before any store read. */
export function scanCredentialRefs(value: string): string[] {
  const names: string[] = []
  for (const match of value.matchAll(new RegExp(TOKEN.source, 'g'))) {
    const inner = match[1] ?? ''
    const parsed = CredentialNameSchema.safeParse(inner)
    if (!parsed.success) {
      throw new CredentialError('E_DENIED', 'malformed credential reference')
    }
    names.push(parsed.data)
  }
  return names
}

/**
 * One pass. The replacement is inserted literally, so a secret that itself
 * contains `{{cred:...}}` or `$&` is not scanned again.
 */
export function applyCredentialRefs(value: string, values: ReadonlyMap<string, string>): string {
  return value.replace(new RegExp(TOKEN.source, 'g'), (_full, inner: string) => {
    const secret = values.get(inner)
    if (secret === undefined) {
      throw new CredentialError('E_DENIED', `missing credential {{cred:${inner}}}`)
    }
    return secret
  })
}
