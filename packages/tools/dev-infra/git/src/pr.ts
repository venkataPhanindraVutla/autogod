import path from 'node:path'
import type { EscalationTrigger, Tier, TierEscalation } from '../../../../capability-spec/src/index.js'
import { gateByGrant, type ToolContext, type ToolResultBody } from '../../../../shared/src/index.js'
import { ifAborted, mapOutput, summarizeFailure } from './command.js'
import { prCreateCapability, prViewCapability } from './capabilities.js'
import { activeTriggers, evaluate, inside } from './policy.js'
import {
  GH_NEEDED,
  GH_OUTPUT,
  GH_UNAUTHENTICATED,
  GIT_REJECTED,
  HOST_MISMATCH,
  NO_REMOTE,
  PR_UNDO,
  REMOTE_UNPARSED,
  SECRET_BLOCKED,
  applied,
  failed,
  preview,
  type PublicBefore,
} from './result.js'
import { commandNeeds, shQuote, type CommandOutput, type CommandRequest, type CommandRunner } from './runner.js'
import { textIsSecret } from './scan.js'
import type { PrCreateArgs, PrViewArgs } from './schema.js'

const RULES: readonly TierEscalation[] = [{ trigger: 'path_outside_root', raise_to: 3 }]

/**
 * gh argv is built by this module, so every token after `gh pr <verb>` is data. The shell policy still
 * reads the raw string, quotes included, and treats a title like "Fix glob? -f" as a glob delete. That
 * is not waved through: the tool counts what the shell will compute for the command it is about to run,
 * so such a title makes the call tier 3 and needs a click. The capability declares both triggers, so the
 * plan preview shows the same raise.
 */
function ghNeeds(argv: readonly string[], repo: string, grant: ToolContext['grant']): { tier: Tier; triggers: EscalationTrigger[] } {
  return commandNeeds(toCommand(argv), repo, grant)
}

/** Environment gh runs with. Documented in the preview; applied by the runner. */
const GH_ENV = { GH_PROMPT_DISABLED: '1', GH_PAGER: 'cat', NO_COLOR: '1' } as const

const DIFF_PATHS = 100

export interface PrDeps {
  runner: CommandRunner
}

export interface ParsedRemote {
  host: string
  slug: string
}

const SLUG = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/

/**
 * Host and owner/repo from a remote url. Credentials in the url are dropped
 * here and the url itself is never returned, logged or put in an error.
 */
export function parseRemoteUrl(raw: string): ParsedRemote | null {
  const url = raw.trim()
  let host: string
  let rest: string
  const scp = /^(?:[^@/\s]+@)?([A-Za-z0-9.-]+):(?!\/\/)(.+)$/.exec(url)
  const scheme = /^(?:https|ssh|git):\/\/(?:[^@/]*@)?([A-Za-z0-9.-]+)(?::\d+)?\/(.+)$/.exec(url)
  if (scheme) {
    host = scheme[1] ?? ''
    rest = scheme[2] ?? ''
  } else if (scp) {
    host = scp[1] ?? ''
    rest = scp[2] ?? ''
  } else {
    return null
  }
  const slug = rest.replace(/\/+$/, '').replace(/\.git$/, '')
  if (host.length === 0 || !SLUG.test(slug)) return null
  return { host: host.toLowerCase(), slug }
}

export interface DiffSummary {
  files: number
  insertions: number
  deletions: number
  paths: string[]
  truncated: boolean
}

/** `git diff --numstat` lines; a binary file shows `-` and counts as zero lines. */
export function parseNumstat(text: string): DiffSummary {
  let insertions = 0
  let deletions = 0
  const names: string[] = []
  for (const line of text.split('\n')) {
    const match = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(line)
    if (!match) continue
    insertions += match[1] === '-' ? 0 : Number(match[1])
    deletions += match[2] === '-' ? 0 : Number(match[2])
    names.push(match[3] ?? '')
  }
  return {
    files: names.length,
    insertions,
    deletions,
    paths: names.slice(0, DIFF_PATHS).map((name) => (textIsSecret(name) ? '[redacted]' : name)),
    truncated: names.length > DIFF_PATHS,
  }
}

export function prCreateArgv(args: PrCreateArgs, target: string): string[] {
  // gh refuses to run non-interactively without --body, so an empty one is explicit.
  const argv = ['gh', 'pr', 'create', '--repo', target, '--title', args.title, '--base', args.base, '--head', args.head, '--body', args.body ?? '']
  if (args.draft) argv.push('--draft')
  return argv
}

export function prListArgv(args: { base: string; head: string }, target: string): string[] {
  return ['gh', 'pr', 'list', '--repo', target, '--head', args.head, '--base', args.base, '--state', 'open', '--json', 'url,number']
}

const VIEW_FIELDS = 'number,url,title,state,isDraft,baseRefName,headRefName,additions,deletions,changedFiles'

export function prViewArgv(selector: string, target: string): string[] {
  return ['gh', 'pr', 'view', selector, '--repo', target, '--json', VIEW_FIELDS]
}

/** Each token is single-quoted so the shell parser sees data, never syntax. */
export function toCommand(argv: readonly string[]): string {
  return argv.map((token, index) => (index < 3 && /^[a-z]+$/.test(token) ? token : shQuote(token))).join(' ')
}

function request(args: { timeout_ms: number }, ctx: ToolContext): CommandRequest {
  return { timeoutMs: args.timeout_ms, grant: ctx.grant, signal: ctx.signal }
}

interface Target {
  host: string
  slug: string
  /** Value for gh --repo. */
  target: string
}

type Common = Pick<PrCreateArgs, 'repo' | 'remote' | 'host' | 'timeout_ms'>

/**
 * Shared by both capabilities: repo placement, the configured remote's host,
 * and gh presence and login. Returns a refusal or the resolved target.
 */
async function preflight(
  args: Common,
  ctx: ToolContext,
  deps: PrDeps,
  tier: 0 | 2,
  before: PublicBefore,
  extra: { tier: Tier; triggers: readonly EscalationTrigger[] } = { tier: 0, triggers: [] },
): Promise<{ failure: ToolResultBody } | { target: Target; before: PublicBefore }> {
  const repo = path.resolve(args.repo)
  const outside = !inside(repo, ctx.grant?.roots ?? [])
  const gate = evaluate(tier, RULES, activeTriggers({ outside, extra: extra.triggers }))
  const gateTier: Tier = extra.tier > gate.tier ? extra.tier : gate.tier
  // The extra triggers are what the shell will read in the gh command this call is about to run.
  const escalations = [...new Set([...gate.escalations, ...extra.triggers])]
  const gated: PublicBefore = { ...before, tier: gateTier, escalations }
  const refused = gateByGrant(ctx.grant, { tier: gateTier, triggers: escalations }, ctx.dryRun, gated)
  if (refused) return { failure: refused }
  const git = request(args, ctx)
  const remote = await deps.runner.run(`git remote get-url -- ${shQuote(args.remote)}`, repo, git)
  const remoteFailure = mapOutput(remote, 'git', gated, ctx.dryRun)
  if (remoteFailure) {
    const explanation = remoteFailure.error?.explanation === GIT_REJECTED ? NO_REMOTE : undefined
    return { failure: explanation ? failed(ctx.dryRun, 'E_UNSUPPORTED', explanation, gated) : remoteFailure }
  }
  const parsed = parseRemoteUrl(remote.stdout.split('\n')[0] ?? '')
  if (!parsed) return { failure: failed(ctx.dryRun, 'E_UNSUPPORTED', REMOTE_UNPARSED, gated) }
  // The host comes from the repository's own remote. A caller-supplied host can only agree with it.
  if (args.host !== undefined && args.host !== parsed.host) return { failure: failed(ctx.dryRun, 'E_DENIED', HOST_MISMATCH, gated) }
  const withRepo: PublicBefore = { ...gated, repository: parsed.slug, host: parsed.host }
  const auth = await deps.runner.run(toCommand(['gh', 'auth', 'status', '--hostname', parsed.host]), repo, request(args, ctx))
  if (auth.code === 'E_TIMEOUT' || auth.code === 'E_DENIED' || auth.code === 'E_UNSUPPORTED' || auth.exitCode === 127) {
    const mapped = mapOutput(auth, 'gh', withRepo, ctx.dryRun)
    const missing = mapped?.error?.code === 'E_UNSUPPORTED'
    return { failure: missing ? failed(ctx.dryRun, 'E_UNSUPPORTED', GH_NEEDED, withRepo) : (mapped ?? failed(ctx.dryRun, 'E_DENIED', GH_UNAUTHENTICATED, withRepo)) }
  }
  // gh auth status exits non-zero when no login exists for the host. Its output is not shown: it can name accounts.
  if (auth.exitCode !== 0) return { failure: failed(ctx.dryRun, 'E_DENIED', GH_UNAUTHENTICATED, withRepo) }
  return { target: { host: parsed.host, slug: parsed.slug, target: `${parsed.host}/${parsed.slug}` }, before: withRepo }
}

function jsonOf(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function existingPr(output: CommandOutput): { url: string; number: number } | null | 'bad' {
  const parsed = jsonOf(output.stdout)
  if (!Array.isArray(parsed)) return 'bad'
  const first: unknown = parsed[0]
  if (first === undefined) return null
  if (typeof first !== 'object' || first === null) return 'bad'
  const { url, number } = first as { url?: unknown; number?: unknown }
  if (typeof url !== 'string' || typeof number !== 'number') return 'bad'
  return { url, number }
}

function viewState(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const v = value as Record<string, unknown>
  if (typeof v.number !== 'number' || typeof v.url !== 'string') return null
  return {
    number: v.number,
    url: v.url,
    title: typeof v.title === 'string' ? v.title : undefined,
    state: typeof v.state === 'string' ? v.state : undefined,
    draft: typeof v.isDraft === 'boolean' ? v.isDraft : undefined,
    base: typeof v.baseRefName === 'string' ? v.baseRefName : undefined,
    head: typeof v.headRefName === 'string' ? v.headRefName : undefined,
    additions: typeof v.additions === 'number' ? v.additions : undefined,
    deletions: typeof v.deletions === 'number' ? v.deletions : undefined,
    changed_files: typeof v.changedFiles === 'number' ? v.changedFiles : undefined,
  }
}

/**
 * A pull request title comes from the remote host. It is returned for reading
 * and tagged untrusted so it cannot supply an argument to a tier >= 2 action.
 */
const UNTRUSTED = { untrusted: true, source: 'tool_output' } as const

export async function executePrCreate(args: PrCreateArgs, ctx: ToolContext, deps: PrDeps): Promise<ToolResultBody> {
  const early = ifAborted(ctx.signal, ctx.dryRun)
  if (early) return early
  const base: PublicBefore = {
    action: 'pr_create',
    tier: prCreateCapability.tier,
    escalations: [],
    rung: 'T1',
    remote: args.remote,
    base: args.base,
    head: args.head,
    draft: args.draft,
  }
  if ([args.title, args.body ?? '', args.base, args.head].some((text) => textIsSecret(text))) {
    return failed(ctx.dryRun, 'E_DENIED', SECRET_BLOCKED, base)
  }
  const repo = path.resolve(args.repo)
  // The create command's own text: a title with a `?` or a `git push -f` in it counts here, not after the user said yes.
  const create = ghNeeds(prCreateArgv(args, `${args.host ?? 'github.com'}/owner/repo`), repo, ctx.grant)
  const pre = await preflight(args, ctx, deps, 2, base, { tier: create.tier > 2 ? create.tier : 0, triggers: create.triggers })
  if ('failure' in pre) return pre.failure
  const { target, before } = pre

  const diff = await deps.runner.run(`git diff --numstat ${shQuote(`${args.base}...${args.head}`)} --`, repo, request(args, ctx))
  const diffFailure = mapOutput(diff, 'git', before, ctx.dryRun)
  if (diffFailure) return diffFailure
  const summary = parseNumstat(diff.stdout)

  // Look before creating: a retry after a lost response must find the first PR, not make a second.
  const listed = await deps.runner.run(toCommand(prListArgv(args, target.target)), repo, request(args, ctx))
  const listFailure = mapOutput(listed, 'gh', before, ctx.dryRun)
  if (listFailure) return listFailure
  const found = existingPr(listed)
  if (found === 'bad') return failed(ctx.dryRun, 'E_UNSUPPORTED', GH_OUTPUT, before)

  const argv = prCreateArgv(args, target.target)
  const note = args.draft
    ? 'draft pull request: not ready for review until it is marked ready'
    : 'NOT a draft: the pull request is ready for review as soon as it is created'
  if (ctx.dryRun) {
    return preview(before, {
      argv,
      env: GH_ENV,
      draft: args.draft,
      note,
      repository: target.slug,
      host: target.host,
      diff: summary,
      existing_pr: found,
      would_create: found === null,
    })
  }

  if (found) {
    const state = await readBack(deps.runner, repo, args, ctx, target, String(found.number))
    return applied(before, { created: false, existing: true, ...found, ...(state ? { pr: state } : {}) }, null, PR_UNDO)
  }

  const created = await deps.runner.run(toCommand(argv), repo, request(args, ctx))
  const failure = mapOutput(created, 'gh', before)
  if (failure) {
    // gh may echo what it was given; only the redacted summary is kept.
    if (failure.error?.explanation === GIT_REJECTED) {
      const detail = summarizeFailure(created)
      return failed(false, 'E_DENIED', detail.length > 0 ? `gh could not create the pull request: ${detail}` : 'gh could not create the pull request', before)
    }
    return failure
  }
  const url = createdUrl(created.stdout, target)
  if (!url) return applied(before, { created: true, read_back: 'unavailable' }, null, PR_UNDO)
  const state = await readBack(deps.runner, repo, args, ctx, target, String(url.number))
  return applied(
    before,
    { created: true, existing: false, url: url.url, number: url.number, ...(state ? { pr: state } : { read_back: 'unavailable' }) },
    null,
    PR_UNDO,
  )
}

function createdUrl(stdout: string, target: Target): { url: string; number: number } | null {
  const lines = stdout.split('\n').map((line) => line.trim())
  const prefix = `https://${target.host}/${target.slug}/pull/`
  for (const line of lines.reverse()) {
    if (!line.startsWith(prefix)) continue
    const rest = line.slice(prefix.length)
    if (/^\d+$/.test(rest)) return { url: line, number: Number(rest) }
  }
  return null
}

async function readBack(
  runner: CommandRunner,
  repo: string,
  args: Common,
  ctx: ToolContext,
  target: Target,
  selector: string,
): Promise<Record<string, unknown> | null> {
  const output = await runner.run(toCommand(prViewArgv(selector, target.target)), repo, request(args, ctx))
  if (output.exitCode !== 0 || output.code !== undefined) return null
  const state = viewState(jsonOf(output.stdout))
  return state ? { ...state, title: undefined } : null
}

export async function executePrView(args: PrViewArgs, ctx: ToolContext, deps: PrDeps): Promise<ToolResultBody> {
  const early = ifAborted(ctx.signal, ctx.dryRun)
  if (early) return early
  const base: PublicBefore = {
    action: 'pr_view',
    tier: prViewCapability.tier,
    escalations: [],
    rung: 'T1',
    remote: args.remote,
    ...(args.head === undefined ? {} : { head: args.head }),
  }
  const pre = await preflight(args, ctx, deps, 0, base)
  if ('failure' in pre) return pre.failure
  const { target, before } = pre
  const selector = args.number !== undefined ? String(args.number) : (args.head ?? '')
  const output = await deps.runner.run(toCommand(prViewArgv(selector, target.target)), path.resolve(args.repo), request(args, ctx))
  const failure = mapOutput(output, 'gh', before, ctx.dryRun)
  if (failure) {
    if (failure.error?.explanation === GIT_REJECTED) {
      return failed(ctx.dryRun, 'E_UNSUPPORTED', 'gh could not read that pull request', before)
    }
    return failure
  }
  const state = viewState(jsonOf(output.stdout))
  if (!state) return failed(ctx.dryRun, 'E_UNSUPPORTED', GH_OUTPUT, before)
  return applied({ ...before }, { ...state, ...UNTRUSTED }, null, 'a read changes nothing')
}
