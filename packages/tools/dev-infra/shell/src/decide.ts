import path from 'node:path'
import { homedir } from 'node:os'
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
  /** A policy refusal carries the tier and triggers an approval must cover (ADR-0011); a hard deny carries neither. */
  error?: { code: ErrorCode; explanation: string; required_tier?: Tier; required_triggers?: EscalationTrigger[] }
}

function under(candidate: string, prefix: string): boolean {
  return candidate === prefix || candidate.startsWith(`${prefix}/`)
}

function expandUser(token: string): string {
  if (token === '~' || token.startsWith('~/')) return homedir() + token.slice(1)
  if (token === '$HOME' || token.startsWith('$HOME/')) return homedir() + token.slice('$HOME'.length)
  if (token === '${HOME}' || token.startsWith('${HOME}/')) return homedir() + token.slice('${HOME}'.length)
  return token
}

/**
 * A path the policy cannot resolve before the command runs. It is checked as `/`, which is outside every
 * granted root, so the command is raised for confirmation instead of judged by a guess.
 */
const UNRESOLVED = '/'

/** Any expansion left after the home forms: a variable or a substitution decides the real target at run time. */
function isOpaqueWord(word: string): boolean {
  const expanded = expandUser(word)
  return expanded.includes('$') || expanded.includes('`')
}

const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'csh', 'tcsh'])
const INTERPRETERS = new Set([...SHELLS, 'python', 'python3', 'node', 'perl', 'ruby', 'php', 'osascript', 'deno', 'bun'])
/** Programs whose real arguments come from text the parser never sees. */
const INDIRECT = new Set(['eval', 'source', '.', 'xargs', 'sudo', 'doas', 'exec'])
const CODE_FLAGS = new Set(['-c', '-e', '--eval', '-'])

/**
 * Code the policy cannot read: `eval`, `xargs`, `sudo`, an interpreter given `-c` code, or a shell reading a
 * script from a pipe (`curl … | sh`). Running a named script file (`python build.py`) is not opaque.
 */
function isOpaqueCommand(argv: readonly string[]): boolean {
  const program = path.basename(argv[0] ?? '')
  if (INDIRECT.has(program)) return true
  if (!INTERPRETERS.has(program)) return false
  const rest = argv.slice(1)
  if (rest.some((word) => CODE_FLAGS.has(word))) return true
  return rest.every((word) => word.startsWith('-'))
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

/** Flags are not paths; `--opt=value` carries one after the `=`. */
function operandOf(word: string): string | undefined {
  if (!word.startsWith('-')) return word
  const eq = word.indexOf('=')
  return word.startsWith('--') && eq > 0 ? word.slice(eq + 1) : undefined
}

/** Stream devices that discard or echo output; writing to them touches no file. */
const STREAM_DEVICES = new Set(['/dev/null', '/dev/stdout', '/dev/stderr', '/dev/tty'])

function resolveWord(word: string, cwd: string): string | undefined {
  if (isOpaqueWord(word)) return UNRESOLVED
  const resolved = path.resolve(cwd, expandUser(word))
  return STREAM_DEVICES.has(resolved) ? undefined : resolved
}

/**
 * The directory each command runs in. `cd`/`pushd` move it for the commands after them; `popd` and a
 * `cd` to an expansion make it unknown, and an unknown directory is checked as outside every root.
 */
function workingDirs(commands: readonly SimpleCommand[], cwd: string): string[] {
  let current = path.resolve(cwd)
  return commands.map((cmd) => {
    const here = current
    const program = path.basename(cmd.argv[0] ?? '')
    if (program === 'cd' || program === 'pushd') {
      const target = cmd.argv.slice(1).find((word) => !word.startsWith('-'))
      current = target === undefined || target === '~' ? homedir() : (resolveWord(target, current) ?? UNRESOLVED)
    } else if (program === 'popd') {
      current = UNRESOLVED
    }
    return here
  })
}

/**
 * Every operand is a candidate path, not only words with a slash: a bare `..` or a name after `cd ..`
 * leaves the root just as surely. A bare name inside the working directory resolves inside it, so it
 * raises nothing. Unresolvable words and opaque commands are checked as UNRESOLVED.
 */
function matchArgs(command: string, cwd: string, network: boolean, commands: readonly SimpleCommand[], dirs: readonly string[]): Record<string, unknown> {
  const paths: string[] = [path.resolve(cwd)]
  commands.forEach((cmd, index) => {
    const here = dirs[index] ?? path.resolve(cwd)
    paths.push(here)
    if (isOpaqueCommand(cmd.argv)) paths.push(UNRESOLVED)
    const candidates = [...cmd.argv.slice(1).map(operandOf), ...cmd.redirectTargets]
    for (const word of candidates) {
      const resolved = word ? resolveWord(word, here) : undefined
      if (resolved !== undefined) paths.push(resolved)
    }
  })
  return { command, path: path.resolve(cwd), paths, network }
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
  const dirs = workingDirs(commands, args.cwd)
  if (commands.some((command, index) => rmRfHitsSystem(command.argv, dirs[index] ?? args.cwd))) {
    return deny('rm -rf on a system path is denied', capability.tier)
  }
  const context = { roots: args.roots, orgDomains: args.org_domains }
  const matched = matchArgs(args.command, args.cwd, args.network, commands, dirs)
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
      error: { code: 'E_DENIED', explanation: `command policy refused ${names}`, required_tier: tier, required_triggers: escalations },
    }
  }
  return { action: 'allow', tier, escalations }
}
