import {
  ToolResultSchema,
  type ErrorCode,
  type EscalationTrigger,
  type Tier,
  type ToolResult,
} from '../../../../capability-spec/src/index.js'
import { redact, type ToolResultBody } from '../../../../shared/src/index.js'

/** One phrase. Callers must not append a path, a message, or a file body. */
export const SECRET_BLOCKED = 'a secret was detected'

export const NOT_APPLIED = 'the change was not applied'
export const DRY_RUN = 'dry run applies nothing'
export const FORCE_PUSH = 'force push requires confirmation'
export const TESTS_FAILED = 'tests failed before staging'
export const GIT_REJECTED = 'git rejected the command'
export const GIT_MISSING = 'git is not available'
export const COMMIT_REJECTED = 'git rejected the commit'
export const NO_IDENTITY =
  'git user.name and user.email are not set for this repository; set your git identity (git config user.name and git config user.email) and try again'
export const GH_MISSING = 'gh is not available'
export const GH_NEEDED = 'gh is not available; install the GitHub CLI (https://cli.github.com) and run gh auth login'
export const GH_UNAUTHENTICATED = 'gh is not authenticated for this host; run gh auth login and try again'
export const NO_REMOTE = 'the remote is not configured in this repository'
export const REMOTE_UNPARSED = 'the remote url is not a recognized git host url'
export const HOST_MISMATCH = 'the requested host does not match the repository remote'
export const PR_UNDO = 'a pull request is not closed by this tool; close it on the host after review'
export const GH_OUTPUT = 'gh returned output that could not be read'
export const NOT_REPO = 'the path is not a git repository'
export const MARKERS = 'conflict markers could not be parsed'
export const NO_MARKERS = 'no conflict markers to resolve'
export const TIMED_OUT = 'the deadline elapsed before git finished'
export const ABORTED = 'the call was aborted'
export const REFUSED = 'the command was refused'
export const TOO_LARGE = 'a file is too large to scan'
export const SYMLINK = 'refusing to follow a symlink'
export const UNREADABLE = 'the file could not be read'
export const NOTHING_STAGED = 'nothing is staged'
export const NEEDS_KEY = 'a mutation requires an idempotency key on the call'
export const KEY_REUSED = 'idempotency key was already used with different arguments'
export const PUSH_UNDO = 'a published ref is not undone locally'
export const FETCH_UNDO = 'fetch does not move the local branch'
export const STATUS_UNDO = 'status does not change the repository'
export const NO_PARENT = 'the first commit has no parent ref to restore'
export const NO_MARKER = 'nothing was recorded that this call can undo'

export interface PublicBefore {
  action: string
  tier: Tier
  escalations: EscalationTrigger[]
  rung?: 'T0' | 'T1'
  remote?: string
  branch?: string
  force?: boolean
  paths?: string[]
  repository?: string
  host?: string
  base?: string
  head?: string
  draft?: boolean
}

/** redact is the backstop: a token that matches the log rules cannot sit in a result. */
export function state(value: PublicBefore | Record<string, unknown> | null): unknown {
  if (value === null) return null
  return redact(value)
}

export function finish(result: ToolResult): ToolResultBody {
  const redacted: ToolResult = {
    ...result,
    before: redact(result.before),
    after: redact(result.after),
    error: result.error
      ? { code: result.error.code, explanation: scrub(result.error.explanation) }
      : undefined,
  }
  return ToolResultSchema.parse(redacted)
}

function scrub(explanation: string): string {
  const next = redact(explanation)
  return typeof next === 'string' && next.length > 0 ? next : REFUSED
}

export function failed(
  dryRun: boolean,
  code: ErrorCode,
  explanation: string,
  before: PublicBefore | null,
  undoReason = NOT_APPLIED,
): ToolResultBody {
  return finish({
    ok: false,
    dry_run: dryRun,
    before,
    after: null,
    undo_handle: null,
    undo_unavailable_reason: undoReason,
    error: { code, explanation },
  })
}

export function preview(before: PublicBefore, after: Record<string, unknown>): ToolResultBody {
  return finish({
    ok: true,
    dry_run: true,
    before,
    after,
    undo_handle: null,
    undo_unavailable_reason: DRY_RUN,
  })
}

export function applied(before: PublicBefore, after: Record<string, unknown>, undoHandle: string | null, undoReason?: string): ToolResultBody {
  if (undoHandle === null) {
    return finish({
      ok: true,
      dry_run: false,
      before,
      after,
      undo_handle: null,
      undo_unavailable_reason: undoReason ?? NOT_APPLIED,
    })
  }
  return finish({
    ok: true,
    dry_run: false,
    before,
    after,
    undo_handle: undoHandle,
  })
}

export function stopped(
  before: PublicBefore,
  after: Record<string, unknown>,
  code: ErrorCode,
  explanation: string,
  undoHandle: string | null,
  undoReason?: string,
): ToolResultBody {
  if (undoHandle === null) {
    return finish({
      ok: false,
      dry_run: false,
      before,
      after,
      undo_handle: null,
      undo_unavailable_reason: undoReason ?? NOT_APPLIED,
      error: { code, explanation },
    })
  }
  return finish({
    ok: false,
    dry_run: false,
    before,
    after,
    undo_handle: undoHandle,
    error: { code, explanation },
  })
}
