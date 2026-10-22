import path from 'node:path'
import { homedir } from 'node:os'
import { isRootedPath } from '@omnis/shared/platform'
import type { Capability, ErrorCode, EscalationTrigger, Tier } from '@omnis/capability-spec'
import type { ShellArgs } from './capability.js'
import { triggerMatches } from './match.js'
import { BashParseError, parseBash, type SimpleCommand } from './parse.js'

/**
 * macOS install roots. /tmp, /private/tmp and /var/folders are excluded so a
 * temp-dir fixture is not treated as a system path; /var itself still is.
 * The exact root `/` is always a system path.
 */
const SYSTEM_PREFIXES = [
  '/System',
  '/usr',
  '/bin',
  '/sbin',
  '/etc',
  '/var',
  '/private/etc',
  '/private/var',
  '/Library',
  '/Applications',
  '/dev',
  '/opt',
  '/cores',
  '/boot',
  '/Volumes',
] as const

const NOT_SYSTEM = ['/tmp', '/private/tmp', '/var/folders', '/private/var/folders'] as const

export interface ShellDecision {
  action: 'allow' | 'deny'
  tier: Tier
  escalations: EscalationTrigger[]
  error?: { code: ErrorCode; explanation: string }
}

function under(candidate: string, prefix: string): boolean {
  return candidate === prefix || candidate.startsWith(`${prefix}/`)
}

function expandUser(token: string): string {
  if (token === '~' || token.startsWith('~/')) return homedir() + token.slice(1)
  if (token === '$HOME' || token.startsWith('$HOME/')) return homedir() + token.slice('$HOME'.length)
  return token
}

function isSystemResolved(candidate: string): boolean {
  if (NOT_SYSTEM.some((prefix) => under(candidate, prefix))) return false
  if (candidate === '/') return true
  return SYSTEM_PREFIXES.some((prefix) => under(candidate, prefix))
}

export function isSystemPath(token: string, cwd: string): boolean {
  const expanded = expandUser(token)
  const logical = path.resolve(cwd, expanded)
  return isSystemResolved(logical)
}

function rmRfHitsSystem(argv: readonly string[], cwd: string): boolean {
  const start = argv.findIndex((word) => word === 'rm' || word.endsWith('/rm'))
  if (start < 0) return false
  let recursive = false
  let force = false
  let flags = true
  const operands: string[] = []
  for (const token of argv.slice(start + 1)) {
    if (flags && token === '--') {
      flags = false
      continue
    }
    if (flags && token.startsWith('-') && token.length > 1 && !token.startsWith('--')) {
      const body = token.slice(1)
      if (body.includes('r') || body.includes('R')) recursive = true
      if (body.includes('f')) force = true
      continue
    }
    flags = false
    operands.push(token)
  }
  if (!recursive || !force) return false
  return operands.some((operand) => isSystemPath(operand, cwd))
}

function looksLikePath(word: string): boolean {
  return (
    isRootedPath(word) ||
    word.startsWith('~') ||
    word.startsWith('./') ||
    word.startsWith('../') ||
    word.startsWith('$HOME') ||
    word.includes('/')
  )
}

function matchArgs(command: string, cwd: string, commands: readonly SimpleCommand[]): Record<string, unknown> {
  const paths: string[] = [path.resolve(cwd)]
  for (const cmd of commands) {
    for (const word of cmd.argv.slice(1)) {
      if (looksLikePath(word)) paths.push(path.resolve(cwd, expandUser(word)))
    }
    for (const target of cmd.redirectTargets) {
      if (looksLikePath(target) || target.startsWith('.') || path.isAbsolute(target)) {
        paths.push(path.resolve(cwd, expandUser(target)))
      }
    }
  }
  return { command, path: path.resolve(cwd), paths }
}

function deny(explanation: string, tier: Tier): ShellDecision {
  return { action: 'deny', tier, escalations: [], error: { code: 'E_DENIED', explanation } }
}

/**
 * Hard-deny rm -rf on a system path, then apply the capability's escalation
 * list. A missing policy decision approves only the base tier: a raised
 * tier is refused. allowed_tier cannot lower the tier that was computed.
 */
export function assessCommand(capability: Capability, args: ShellArgs): ShellDecision {
  let commands: SimpleCommand[]
  try {
    commands = parseBash(args.command)
  } catch (error) {
    if (error instanceof BashParseError) return deny('the command could not be parsed', capability.tier)
    throw error
  }
  if (commands.length === 0) return deny('the command could not be parsed', capability.tier)
  if (commands.some((command) => rmRfHitsSystem(command.argv, args.cwd))) {
    return deny('rm -rf on a system path is denied', capability.tier)
  }
  const context = { roots: args.roots, orgDomains: args.org_domains }
  const matched = matchArgs(args.command, args.cwd, commands)
  let tier: Tier = capability.tier
  const escalations: EscalationTrigger[] = []
  for (const rule of capability.tier_escalation) {
    if (!triggerMatches(rule.trigger, matched, context)) continue
    escalations.push(rule.trigger)
    if (rule.raise_to > tier) tier = rule.raise_to
  }
  if (tier < capability.tier) tier = capability.tier
  const ceiling = args.policy?.allowed_tier ?? capability.tier
  const approved = new Set(args.policy?.triggers ?? [])
  const missing = escalations.filter((trigger) => !approved.has(trigger))
  if (tier > ceiling || missing.length > 0) {
    const names = missing.length > 0 ? missing.join(', ') : 'the raised tier'
    return {
      action: 'deny',
      tier,
      escalations,
      error: { code: 'E_DENIED', explanation: `command policy refused ${names}` },
    }
  }
  return { action: 'allow', tier, escalations }
}
