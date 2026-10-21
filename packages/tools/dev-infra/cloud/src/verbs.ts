export type CloudProvider = 'aws' | 'gcloud' | 'az'

/** Unknown verbs are not treated as read-only. The mutate capability is the other door. */
export function isReadOnly(provider: CloudProvider, operation: string): boolean {
  if (provider === 'aws') return /^(describe|get|list|lookup|head)-[a-z0-9-]+$/.test(operation)
  if (provider === 'gcloud') return operation === 'list' || operation === 'describe' || operation === 'get'
  return operation === 'list' || operation === 'show'
}

const FORBIDDEN = /^(--profile(=|$)|--configuration(=|$)|--output(=|$)|--format(=|$))/

export function forbidsProfileOverride(token: string): boolean {
  return FORBIDDEN.test(token)
}
