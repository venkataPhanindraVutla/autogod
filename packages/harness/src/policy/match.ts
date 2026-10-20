import path from 'node:path'
import type { EscalationTrigger } from '@omnis/capability-spec'

export interface MatchContext {
  roots: readonly string[]
  orgDomains: readonly string[]
}

const PATH_KEYS = new Set([
  'path',
  'paths',
  'file',
  'files',
  'target',
  'targets',
  'source',
  'dest',
  'destination',
])

const PROFILE_KEYS = new Set(['profile', 'aws_profile', 'awsprofile', 'cloud_profile', 'cloudprofile'])

const RECIPIENT_KEYS = new Set(['to', 'cc', 'bcc', 'recipient', 'recipients', 'email'])

const PROD_PROFILE = /^(prod|production)([_-].*)?$/i

const EMAIL = /[A-Z0-9._%+-]+@([A-Z0-9.-]+\.[A-Z]{2,})/gi

function stringsOf(value: unknown, out: string[]): void {
  if (typeof value === 'string') {
    out.push(value)
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) stringsOf(item, out)
  }
}

function valuesFor(args: Record<string, unknown>, keys: Set<string>): string[] {
  const out: string[] = []
  for (const [key, value] of Object.entries(args)) {
    if (keys.has(key.toLowerCase())) stringsOf(value, out)
  }
  return out
}

function allStrings(args: Record<string, unknown>): string[] {
  const out: string[] = []
  for (const value of Object.values(args)) stringsOf(value, out)
  return out
}

function hasForceFlag(value: string): boolean {
  return value.split(/\s+/).some((token) => token === '--force' || token === '-f')
}

function isInside(candidate: string, root: string): boolean {
  const resolvedRoot = path.resolve(root)
  const resolved = path.resolve(resolvedRoot, candidate)
  const relative = path.relative(resolvedRoot, resolved)
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

function pathIsOutside(candidate: string, roots: readonly string[]): boolean {
  if (roots.length === 0) return true
  return roots.every((root) => !isInside(candidate, root))
}

function profileFromCommand(value: string): string[] {
  const found: string[] = []
  const tokens = value.split(/\s+/)
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i] ?? ''
    if (token.startsWith('--profile=')) found.push(token.slice('--profile='.length))
    else if (token === '--profile') {
      const next = tokens[i + 1]
      if (next) found.push(next)
    }
  }
  return found
}

function isProd(value: string): boolean {
  return PROD_PROFILE.test(value)
}

/**
 * Argument patterns from ARCHITECTURE §6. A trigger fires only when the
 * capability lists it; this function decides whether the arguments match.
 * Matching never lowers a tier. The caller takes the max raise_to.
 */
export function triggerMatches(
  trigger: EscalationTrigger,
  args: Record<string, unknown>,
  context: MatchContext,
): boolean {
  if (trigger === 'glob_delete') {
    return allStrings(args).some((value) => /[*?]/.test(value))
  }
  if (trigger === 'git_force_push') {
    if (args.force === true) return true
    return allStrings(args).some((value) => hasForceFlag(value))
  }
  if (trigger === 'path_outside_root') {
    return valuesFor(args, PATH_KEYS).some((candidate) => pathIsOutside(candidate, context.roots))
  }
  if (trigger === 'prod_cloud_profile') {
    if (valuesFor(args, PROFILE_KEYS).some((value) => isProd(value))) return true
    return allStrings(args).some((value) => profileFromCommand(value).some((profile) => isProd(profile)))
  }
  if (trigger === 'external_recipient') {
    const domains = new Set(context.orgDomains.map((domain) => domain.toLowerCase()))
    for (const value of valuesFor(args, RECIPIENT_KEYS)) {
      const emails = value.matchAll(EMAIL)
      for (const email of emails) {
        const domain = email[1]?.toLowerCase()
        if (domain && !domains.has(domain)) return true
      }
    }
    return false
  }
  if (trigger === 'docker_prune') {
    if (args.prune === true) return true
    return allStrings(args).some((value) => /\bdocker\b[\s\S]*\bsystem\b[\s\S]*\bprune\b/.test(value))
  }
  return false
}

const TARGET_KEYS = new Set([...PATH_KEYS, ...PROFILE_KEYS, ...RECIPIENT_KEYS, 'command', 'branch', 'resource'])

/** Exact argument strings for the confirm sheet. Counts are not a substitute. */
export function exactTargets(args: Record<string, unknown>): string[] {
  const targets = valuesFor(args, TARGET_KEYS)
  for (const value of allStrings(args)) {
    if (hasForceFlag(value) || /\bdocker\b[\s\S]*\bprune\b/.test(value)) targets.push(value)
  }
  return [...new Set(targets)]
}
