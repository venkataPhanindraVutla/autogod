import type { Grant, GrantMethod, TriggerId } from './types.js'

const TIERS = [0, 1, 2, 3]
const METHODS: readonly GrantMethod[] = ['auto', 'notify', 'click', 'key', 'voice']
const TRIGGERS = [
  'glob_delete',
  'path_outside_root',
  'git_force_push',
  'external_recipient',
  'docker_prune',
  'prod_cloud_profile',
  'payment_or_purchase',
  'publish_or_post',
  'media_capture_on',
  'network_access',
  'resend',
]
const KEYS = ['tier', 'triggers', 'method', 'roots', 'org_domains', 'task_id', 'node_id']

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

/**
 * Same checks as capability-spec `GrantSchema` (ADR-0011); shared cannot import
 * it. Strict: an unknown key makes the grant invalid, so it cannot smuggle one.
 */
export function parseGrant(input: unknown): Grant | undefined {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return undefined
  const record = input as Record<string, unknown>
  if (Object.keys(record).some((key) => !KEYS.includes(key))) return undefined
  if (typeof record.tier !== 'number' || !TIERS.includes(record.tier)) return undefined
  if (!strings(record.triggers) || record.triggers.some((item) => !TRIGGERS.includes(item))) return undefined
  if (typeof record.method !== 'string' || !METHODS.includes(record.method as GrantMethod)) return undefined
  if (!strings(record.roots) || !strings(record.org_domains)) return undefined
  if (typeof record.task_id !== 'string' || record.task_id.length === 0) return undefined
  if (typeof record.node_id !== 'string' || record.node_id.length === 0) return undefined
  return {
    tier: record.tier as Grant['tier'],
    triggers: [...record.triggers] as TriggerId[],
    method: record.method as GrantMethod,
    roots: [...record.roots],
    org_domains: [...record.org_domains],
    task_id: record.task_id,
    node_id: record.node_id,
  }
}
