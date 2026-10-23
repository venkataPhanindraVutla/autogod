/**
 * Local copy of packages/harness/src/policy/match.ts. ADR-0002 forbids a
 * tool from importing the harness, and the shell still has to apply the
 * same argument rules before it spawns. Matching never lowers a tier.
 */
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

/** Keys whose value is a whole shell command, not a path. */
const COMMAND_KEYS = new Set(['command', 'cmd', 'script'])

/** Commands that delete what they are given (POSIX, PowerShell and cmd). `-delete` covers `find ... -delete`. */
const DELETE_VERBS = new Set(['rm', 'rmdir', 'unlink', 'shred', 'srm', 'trash', 'rimraf', 'del', 'erase', 'rd', 'remove-item', 'ri', '-delete'])

/** Shell parameters that look like globs: `$?`, `$*`, `$#`, and `${...}` expansions such as `${var:?msg}`. */
const SHELL_PARAMETER = /\$\{[^}]*\}|\$[?*#@!$-]/g

/**
 * A command deletes by pattern when it has a delete verb and a glob character anywhere in it. The whole
 * command is checked, not one segment, so `rm $(ls *.log)` and `ls *.log | xargs rm` still count.
 */
function commandDeletesByGlob(value: string): boolean {
  const tokens = value.split(/[\s;&|(){}`]+/).map((token) => token.replace(/^['"]+|['"]+$/g, '').toLowerCase())
  const deletes = tokens.some((token) => DELETE_VERBS.has(token) || DELETE_VERBS.has(path.basename(token)))
  return deletes && /[*?]/.test(value.replace(SHELL_PARAMETER, ''))
}

function hasGlobDelete(args: Record<string, unknown>): boolean {
  for (const [key, value] of Object.entries(args)) {
    const strings: string[] = []
    stringsOf(value, strings)
    const command = COMMAND_KEYS.has(key.toLowerCase())
    if (strings.some((item) => (command ? commandDeletesByGlob(item) : /[*?]/.test(item)))) return true
  }
  return false
}

/**
 * A force push in a command string: a `git ... push` whose arguments carry `--force`, a short-flag
 * cluster with `f` (`-f`, `-fu`) or a `+refspec` (`origin +main`). `--force-with-lease` is not a force
 * push here. The same flag outside a git push (`rm -f`, `docker rm -f`) is not one either.
 */
function hasForceFlag(value: string): boolean {
  for (const segment of value.split(/&&|\|\||[;&|\n(){}]/)) {
    const tokens = segment
      .trim()
      .split(/\s+/)
      .map((token) => token.replace(/^['"]+|['"]+$/g, ''))
      .filter((token) => token.length > 0)
    const git = tokens.findIndex((token) => token === 'git' || token.endsWith('/git'))
    if (git < 0) continue
    const push = tokens.indexOf('push', git + 1)
    if (push < 0) continue
    for (const token of tokens.slice(push + 1)) {
      if (token === '--force') return true
      if (/^-[A-Za-z]*f[A-Za-z]*$/.test(token)) return true
      if (token.length > 1 && token.startsWith('+')) return true
    }
  }
  return false
}

/** Every `docker <noun> prune`, with or without -f: the confirmation is the safety, not the flag. */
const DOCKER_PRUNE = /\bdocker\b[\s\S]*\b(?:system|volume|image|container|network|builder)\b[\s\S]*\bprune\b/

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

export function triggerMatches(
  trigger: EscalationTrigger,
  args: Record<string, unknown>,
  context: MatchContext,
): boolean {
  if (trigger === 'glob_delete') {
    // A path argument with a glob is a pattern; a command only when it deletes (`echo $?` is not one).
    return hasGlobDelete(args)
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
    return allStrings(args).some((value) => DOCKER_PRUNE.test(value))
  }
  if (trigger === 'network_access') {
    // ADR-0012: the sandbox has no network unless the call asks for it.
    return args.network === true
  }
  return false
}
