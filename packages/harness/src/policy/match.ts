import path from 'node:path'
import type { EscalationTrigger, TierEscalation } from '@omnis/capability-spec'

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
  // Review 2026-10-23: tools confine these too; checking them here raises at plan time instead of
  // failing at run time.
  'attachments',
  'output_path',
  'backup_dir',
  'image_path',
  'cwd',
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

/** Matching keys at any depth: a path inside a list of blocks (`blocks[].image_path`) counts as much as a top-level one. */
function valuesFor(args: Record<string, unknown>, keys: Set<string>, depth = 0): string[] {
  const out: string[] = []
  for (const [key, value] of Object.entries(args)) {
    if (keys.has(key.toLowerCase())) stringsOf(value, out)
    if (depth >= 4) continue
    const nested = Array.isArray(value) ? value : [value]
    for (const item of nested) {
      if (item !== null && typeof item === 'object' && !Array.isArray(item)) out.push(...valuesFor(item as Record<string, unknown>, keys, depth + 1))
    }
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

const PAGE_URL_KEYS = new Set(['url', 'page_url'])

/**
 * Payment markers, matched on whole path tokens and host labels only (tokens
 * split on / - _ .), case-insensitive. The query string and fragment are
 * ignored, so "?ref=paypal-docs" never fires. We err toward escalation: a
 * "/settings/payments" page or "/docs/pay-with-card" still counts, because
 * a false confirm costs a click and a missed payment page costs money.
 * Hyphenated "order-confirm" and "confirm-order" are the token pairs
 * order+confirm / confirm+order.
 */
const PAYMENT_TOKENS = new Set([
  'checkout',
  'cart',
  'basket',
  'payment',
  'payments',
  'pay',
  'purchase',
  'purchases',
  'buy',
  'billing',
  'subscribe',
  'donate',
])

/** HTML autocomplete payment tokens. A section prefix before them is allowed. */
const PAYMENT_AUTOCOMPLETE = new Set([
  'cc-name',
  'cc-number',
  'cc-exp',
  'cc-exp-month',
  'cc-exp-year',
  'cc-csc',
  'cc-type',
  'transaction-amount',
  'transaction-currency',
])

/**
 * ADR-0008. English labels only; non-English labels are out of scope and rely
 * on the declared action_purpose. Draft-saving labels (save draft, preview,
 * schedule) contain none of these verbs.
 */
const PUBLISH_LABEL =
  /\b(?:publish(?:ing)?|post|go\s+live|make\s+public|share\s+publicly|submit\s+for\s+review|tweet|send\s+to\s+all)\b/i

const PAYMENT_LABEL =
  /\b(?:buy|pay|purchase|place\s+order|complete\s+order|subscribe|checkout|check\s+out|confirm\s+payment)\b/i

/**
 * Strong markers also match as a token prefix, so "checkoutnow" (paypal.com)
 * and "paymentmethods" count. Short markers (pay, cart, buy) never prefix-
 * match: that would flag "payroll" and "cartography".
 */
const PAYMENT_PREFIXES = ['checkout', 'payment', 'purchase', 'billing']

/**
 * Payment processors, matched as an exact host label (not a hyphen part, so
 * "paypal-docs.example.com" stays quiet). Any page on these hosts escalates,
 * including docs pages such as docs.stripe.com: conservative on purpose.
 */
const PROCESSOR_LABELS = new Set([
  'paypal',
  'stripe',
  'braintreegateway',
  'adyen',
  'klarna',
  'afterpay',
  'affirm',
  'squareup',
  'checkout',
  'razorpay',
  'paddle',
  '2checkout',
  'authorize',
])

function hasPaymentTokens(tokens: string[]): boolean {
  if (tokens.some((token) => PAYMENT_TOKENS.has(token))) return true
  if (tokens.some((token) => PAYMENT_PREFIXES.some((prefix) => token.startsWith(prefix)))) return true
  for (let i = 0; i + 1 < tokens.length; i += 1) {
    const pair = `${tokens[i]}+${tokens[i + 1]}`
    if (pair === 'order+confirm' || pair === 'confirm+order') return true
  }
  return false
}

function tokensOf(text: string): string[] {
  return text.toLowerCase().split(/[^a-z0-9]+/).filter((token) => token.length > 0)
}

function urlIsPayment(value: string): boolean {
  let parsed: URL
  try {
    parsed = new URL(value, 'http://relative.invalid')
  } catch {
    return hasPaymentTokens(tokensOf(value.split(/[?#]/)[0] ?? ''))
  }
  const host = parsed.hostname === 'relative.invalid' ? '' : parsed.hostname
  let path = parsed.pathname
  try {
    path = decodeURIComponent(path)
  } catch {
    // keep the raw path: a malformed escape must not hide a marker
  }
  if (host.split('.').some((label) => PROCESSOR_LABELS.has(label))) return true
  return hasPaymentTokens(tokensOf(host)) || hasPaymentTokens(tokensOf(path))
}

function purposeIsPayment(value: string): boolean {
  return value
    .toLowerCase()
    .split(/\s+/)
    .some((token) => PAYMENT_AUTOCOMPLETE.has(token))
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
  if (trigger === 'media_capture_on') {
    // ADR-0007: turning a mic or camera on, or starting a screen or window share. Off never matches.
    if (args.state === 'on' && (args.device === 'mic' || args.device === 'camera')) return true
    return args.target === 'screen' || args.target === 'window'
  }
  if (trigger === 'payment_or_purchase') {
    // Page-derived values may raise a tier here, never lower it: a clean
    // value proves nothing, and the tool re-checks the live page against
    // what was declared.
    if (valuesFor(args, PAGE_URL_KEYS).some((value) => urlIsPayment(value))) return true
    if (valuesFor(args, new Set(['field_purpose'])).some((value) => purposeIsPayment(value))) return true
    return valuesFor(args, new Set(['action_label'])).some((value) => PAYMENT_LABEL.test(value))
  }
  if (trigger === 'publish_or_post') {
    // Same stance as payment: a declaration can raise the tier, never lower it,
    // and the tool re-checks the live element name against the label.
    if (valuesFor(args, new Set(['action_purpose'])).some((value) => value.trim().toLowerCase() === 'publish')) return true
    return valuesFor(args, new Set(['action_label'])).some((value) => PUBLISH_LABEL.test(value))
  }
  if (trigger === 'network_access') {
    // ADR-0012: the shell sandbox has no network unless the call asks for it.
    return args.network === true
  }
  return false
}

const TARGET_KEYS = new Set([...PATH_KEYS, ...PAGE_URL_KEYS, ...PROFILE_KEYS, ...RECIPIENT_KEYS, 'command', 'branch', 'resource'])

/** Exact argument strings for the confirm sheet. Counts are not a substitute. */
export function exactTargets(args: Record<string, unknown>): string[] {
  const targets = valuesFor(args, TARGET_KEYS)
  for (const value of allStrings(args)) {
    if (hasForceFlag(value) || /\bdocker\b[\s\S]*\bprune\b/.test(value)) targets.push(value)
  }
  return [...new Set(targets)]
}

/**
 * One escalation rule against the arguments (ADR-0011). The trigger's fixed
 * matcher always applies; the declared `when` selector only adds to it, so the
 * plan preview raises at least what the tool's own computation would.
 * `path_keys` checks those argument keys against the roots; `equals` fires on
 * an exact argument value.
 */
export function ruleMatches(rule: TierEscalation, args: Record<string, unknown>, context: MatchContext): boolean {
  if (triggerMatches(rule.trigger, args, context)) return true
  const when = rule.when
  if (!when) return false
  if (when.path_keys && when.path_keys.length > 0) {
    const keys = new Set(when.path_keys.map((key) => key.toLowerCase()))
    if (valuesFor(args, keys).some((candidate) => pathIsOutside(candidate, context.roots))) return true
  }
  if (when.equals) {
    const { key, values } = when.equals
    const actual = Object.hasOwn(args, key) ? args[key] : undefined
    const candidates = Array.isArray(actual) ? actual : [actual]
    if (candidates.some((value) => typeof value === 'string' && values.includes(value))) return true
  }
  return false
}
