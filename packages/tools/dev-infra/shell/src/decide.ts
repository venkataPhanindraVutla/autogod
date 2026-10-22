import path from 'node:path'
import { homedir } from 'node:os'
import { isRootedPath } from '@omnis/shared/platform'
import type { Capability, ErrorCode, EscalationTrigger, Tier } from '@omnis/capability-spec'
import { deniedForGrant, grantShortfall, type Grant } from '@omnis/shared'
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
  error?: { code: ErrorCode; explanation: string; required_tier?: Tier; required_triggers?: EscalationTrigger[] }
}

/** What the grant gives the matcher: the harness's roots and org domains, never the plan's. */
export interface ShellContext {
  roots: readonly string[]
  orgDomains: readonly string[]
}

export function contextOf(grant: Grant | undefined): ShellContext {
  return { roots: grant?.roots ?? [], orgDomains: grant?.org_domains ?? [] }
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
 * The tier and triggers the capability's escalation list gives these arguments, and the hard denials
 * that no grant can lift (an unparsable command, rm -rf on a system path). It never looks at what was
 * approved: a dry run reports it, and `assessCommand` compares it to the grant.
 */
export function computeCommand(capability: Capability, args: ShellArgs, context: ShellContext): ShellDecision {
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
  const matched = matchArgs(args.command, args.cwd, commands)
  let tier: Tier = capability.tier
  const escalations: EscalationTrigger[] = []
  for (const rule of capability.tier_escalation) {
    if (!triggerMatches(rule.trigger, matched, context)) continue
    escalations.push(rule.trigger)
    if (rule.raise_to > tier) tier = rule.raise_to
  }
  if (tier < capability.tier) tier = capability.tier
  return { action: 'allow', tier, escalations }
}

/**
 * ADR-0011 tool rule. The computed tier must be within the grant, its triggers approved, and a tier 3
 * must come from a click or a key press. A shortfall is E_DENIED with `required_tier` and
 * `required_triggers`, so the executor raises the node and asks again.
 */
export function assessCommand(capability: Capability, args: ShellArgs, grant: Grant | undefined): ShellDecision {
  const computed = computeCommand(capability, args, contextOf(grant))
  if (computed.action === 'deny') return computed
  const shortfall = grantShortfall(grant, { tier: computed.tier, triggers: computed.escalations })
  if (!shortfall) return computed
  const refused = deniedForGrant(shortfall, false).error!
  return { action: 'deny', tier: computed.tier, escalations: computed.escalations, error: refused as ShellDecision['error'] }
}

/**
 * The grant a tool gives the command it builds itself. The calling tool already checked the call's
 * grant against its own computed tier; this is the same grant, with the working directory added to the
 * roots (a macOS temp dir is spelled two ways) and at least the shell's own tier, so the shell's base
 * tier is not read as a raise. It never adds a trigger and never turns a voice approval into a click.
 */
export function shellGrantFrom(grant: Grant | undefined, cwd: string, extraRoots: readonly string[] = []): Grant | undefined {
  if (!grant) return undefined
  return {
    ...grant,
    tier: grant.tier < 2 ? 2 : grant.tier,
    roots: [...new Set([...grant.roots, ...extraRoots, cwd])],
  }
}
