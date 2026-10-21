export interface RecipientContext {
  /** Domains the user's organisation owns. Supplied by config, never by message content. */
  orgDomains: readonly string[]
  /** Addresses the user has already written to. */
  knownRecipients: readonly string[]
}

function domainOf(recipient: string): string | null {
  const at = recipient.lastIndexOf('@')
  return at > 0 ? recipient.slice(at + 1).toLowerCase() : null
}

/**
 * Recipients that are both outside the org and never written to before.
 * A recipient without a domain (a chat handle) cannot be shown to be internal, so it counts as external.
 * The policy engine (T-005) owns the final tier; this gives it, and the
 * confirm sheet, the exact list.
 */
export function newExternalRecipients(recipients: readonly string[], ctx: RecipientContext): string[] {
  const org = new Set(ctx.orgDomains.map((d) => d.toLowerCase()))
  const known = new Set(ctx.knownRecipients.map((r) => r.toLowerCase()))
  return recipients.filter((r) => {
    const domain = domainOf(r)
    const internal = domain !== null && org.has(domain)
    return !internal && !known.has(r.toLowerCase())
  })
}
