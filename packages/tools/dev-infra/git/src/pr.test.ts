import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import type { ToolResult } from '../../../../capability-spec/src/index.js'
import type { Grant, ToolContext, ToolResultBody } from '../../../../shared/src/index.js'
import { testGrant } from '../../../../shared/src/testing/grant.js'
import { prCreateCapability, prViewCapability } from './capabilities.js'
import { executePrCreate, executePrView, parseNumstat, parseRemoteUrl } from './pr.js'
import { GH_ENV, createShellRunner, type CommandOutput, type CommandRunner } from './runner.js'
import { ArgsError, parsePrCreate, parsePrView } from './schema.js'
import { createGitTools } from './tools.js'

const TOKEN = 'ghp_PlantedSecretValue123'
const ROOT = '/work'
const REPO = '/work/repo'

function ctx(key?: string, dryRun = false, grant: Partial<Grant> = {}): ToolContext {
  return { dryRun, idempotencyKey: key, grant: testGrant({ roots: [ROOT], ...grant }), signal: undefined }
}

const ok = (stdout: string): CommandOutput => ({ exitCode: 0, stdout, stderr: '' })

interface Script {
  remote?: CommandOutput
  auth?: CommandOutput
  diff?: CommandOutput
  list?: CommandOutput
  create?: CommandOutput
  view?: CommandOutput
}

const VIEW = JSON.stringify({
  number: 7,
  url: 'https://github.com/acme/app/pull/7',
  title: 'Add CSV export',
  state: 'OPEN',
  isDraft: true,
  baseRefName: 'main',
  headRefName: 'feat/csv',
  additions: 12,
  deletions: 2,
  changedFiles: 2,
})

/** Records every command. Nothing here spawns git or gh. */
function fake(script: Script = {}): { runner: CommandRunner; calls: string[] } {
  const calls: string[] = []
  const runner: CommandRunner = {
    async run(command) {
      calls.push(command)
      if (command.startsWith('git remote get-url')) return script.remote ?? ok('https://github.com/acme/app.git\n')
      if (command.startsWith('gh auth status')) return script.auth ?? ok('')
      if (command.startsWith('git diff --numstat')) return script.diff ?? ok('10\t1\tsrc/a.ts\n2\t1\tsrc/b.ts\n-\t-\tlogo.png\n')
      if (command.startsWith('gh pr list')) return script.list ?? ok('[]')
      if (command.startsWith('gh pr create')) return script.create ?? ok('https://github.com/acme/app/pull/7\n')
      if (command.startsWith('gh pr view')) return script.view ?? ok(VIEW)
      throw new Error(`unexpected command: ${command}`)
    },
  }
  return { runner, calls }
}

const base = { repo: REPO, title: 'Add CSV export', base: 'main', head: 'feat/csv' }
const created = (calls: string[]): string[] => calls.filter((command) => command.startsWith('gh pr create'))

function all(result: ToolResultBody): string {
  return JSON.stringify(result)
}

describe('T-126 contract', () => {
  it('declares tier, rung, dry_run and escalation for both capabilities', () => {
    expect(prCreateCapability).toMatchObject({
      id: 'dev.git.pr_create',
      tier: 2,
      rungs: ['T1'],
      dry_run: true,
      idempotency_key: 'dev.git.pr_create',
    })
    expect(prViewCapability).toMatchObject({ id: 'dev.git.pr_view', tier: 0, rungs: ['T1'], dry_run: false })
    const tools = createGitTools({ runner: fake().runner })
    expect(tools.prCreate.tier).toBe(2)
    expect(tools.prCreate.description).toContain('untrusted')
    expect(tools.prView.tier).toBe(0)
    expect(tools.tools.map((tool) => tool.id)).toContain('dev.git.pr_create')
  })

  it('never passes --fill and never reads a token', () => {
    const text = readFileSync(new URL('./pr.ts', import.meta.url), 'utf8')
    expect(text.includes('--fill')).toBe(false)
    expect(/GH_TOKEN|GITHUB_TOKEN|--with-token/.test(text)).toBe(false)
  })
})

describe('dev.git.pr_create', () => {
  it('dry run creates nothing and shows the full plan', async () => {
    const { runner, calls } = fake()
    const result = await executePrCreate(parsePrCreate({ ...base, body: 'Adds export.' }), ctx('dry', true), { runner })
    expect(result.ok).toBe(true)
    expect(result.dry_run).toBe(true)
    expect(created(calls)).toEqual([])
    const after = result.after as Record<string, unknown>
    expect(after.argv).toEqual([
      'gh', 'pr', 'create', '--repo', 'github.com/acme/app', '--title', 'Add CSV export',
      '--base', 'main', '--head', 'feat/csv', '--body', 'Adds export.', '--draft',
    ])
    expect(Array.isArray(after.argv)).toBe(true)
    expect(after.diff).toMatchObject({ files: 3, insertions: 12, deletions: 2 })
    expect(after.env).toEqual({ GH_PROMPT_DISABLED: '1', GH_PAGER: 'cat', NO_COLOR: '1' })
    expect(after.would_create).toBe(true)
    expect(calls.some((command) => command.includes('--numstat') && command.includes('main...feat/csv'))).toBe(true)
    expect(result.undo_handle).toBeNull()
  })

  it('a non-draft pull request is the same tier and the preview says so', async () => {
    const { runner } = fake()
    const draft = await executePrCreate(parsePrCreate(base), ctx('d1', true), { runner })
    const live = await executePrCreate(parsePrCreate({ ...base, draft: false }), ctx('d2', true), { runner })
    expect((draft.before as { tier: number }).tier).toBe(2)
    expect((live.before as { tier: number }).tier).toBe(2)
    const after = live.after as { argv: string[]; draft: boolean; note: string }
    expect(after.draft).toBe(false)
    expect(after.argv).not.toContain('--draft')
    expect(after.note).toContain('NOT a draft')
    expect((draft.after as { note: string }).note).toContain('draft pull request')
  })

  it('creates a draft pull request and reads it back', async () => {
    const { runner, calls } = fake()
    const result = await executePrCreate(parsePrCreate(base), ctx('live'), { runner })
    expect(result.ok).toBe(true)
    expect(created(calls)).toHaveLength(1)
    expect(created(calls)[0]).toContain("'--draft'")
    expect(created(calls)[0]).toContain("'--body' ''")
    expect(result.after).toMatchObject({
      created: true,
      number: 7,
      url: 'https://github.com/acme/app/pull/7',
      pr: { state: 'OPEN', draft: true, base: 'main', head: 'feat/csv' },
    })
    expect(result.undo_handle).toBeNull()
    expect(result.undo_unavailable_reason).toContain('not closed')
    expect(calls.some((command) => command.startsWith('gh pr view'))).toBe(true)
  })

  it('failure path: a host that differs from the configured remote is E_DENIED', async () => {
    const { runner, calls } = fake()
    const result = await executePrCreate(parsePrCreate({ ...base, host: 'evil.example.com' }), ctx('host'), { runner })
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe('E_DENIED')
    expect(result.error?.explanation).toContain('does not match')
    expect(calls.some((command) => command.startsWith('gh '))).toBe(false)
    const same = await executePrCreate(parsePrCreate({ ...base, host: 'GitHub.com' }), ctx('host2', true), { runner })
    expect(same.ok).toBe(true)
  })

  it('failure path: gh missing is E_UNSUPPORTED with an explanation, in dry run too', async () => {
    const { runner, calls } = fake({ auth: { exitCode: 127, stdout: '', stderr: 'gh: command not found' } })
    for (const dry of [true, false]) {
      const result = await executePrCreate(parsePrCreate(base), ctx(`missing-${dry}`, dry), { runner })
      expect(result.ok).toBe(false)
      expect(result.error?.code).toBe('E_UNSUPPORTED')
      expect(result.error?.explanation).toContain('install the GitHub CLI')
    }
    expect(created(calls)).toEqual([])
  })

  it('failure path: a runner failure during a dry run is still a dry run and keeps the tier', async () => {
    // Without the PTY helper (plain Linux CI) the runner reports E_UNSUPPORTED before git or gh runs.
    const failures: Array<[keyof Script, CommandOutput]> = [
      ['remote', { exitCode: 1, stdout: '', code: 'E_UNSUPPORTED' }],
      ['remote', { exitCode: 127, stdout: '' }],
      ['auth', { exitCode: 1, stdout: '', code: 'E_DENIED' }],
      ['diff', { exitCode: 1, stdout: '', code: 'E_TIMEOUT' }],
      ['list', { exitCode: 127, stdout: '' }],
    ]
    for (const [step, output] of failures) {
      const { runner, calls } = fake({ [step]: output })
      const result = await executePrCreate(parsePrCreate(base), ctx(`dry-${step}`, true), { runner })
      expect(result.ok, step).toBe(false)
      expect(result.dry_run, step).toBe(true)
      expect(result.before, step).toMatchObject({ tier: 2 })
      expect(created(calls)).toEqual([])
    }
    const { runner } = fake({ remote: { exitCode: 1, stdout: '', code: 'E_UNSUPPORTED' } })
    const view = await executePrView(parsePrView({ repo: REPO, number: 7 }), ctx(undefined, true), { runner })
    expect(view.dry_run).toBe(true)
    expect(view.error?.code).toBe('E_UNSUPPORTED')
  })

  it('failure path: unauthenticated gh is E_DENIED with an explanation and shows no gh output', async () => {
    const { runner, calls } = fake({ auth: { exitCode: 1, stdout: '', stderr: `not logged in ${TOKEN}` } })
    const result = await executePrCreate(parsePrCreate(base), ctx('unauth'), { runner })
    expect(result.error?.code).toBe('E_DENIED')
    expect(result.error?.explanation).toContain('gh auth login')
    expect(all(result)).not.toContain(TOKEN)
    expect(created(calls)).toEqual([])
  })

  it('failure path: an unconfigured or unparseable remote refuses', async () => {
    const none = fake({ remote: { exitCode: 2, stdout: '', stderr: 'error: No such remote' } })
    const a = await executePrCreate(parsePrCreate(base), ctx('r1'), { runner: none.runner })
    expect(a.error?.code).toBe('E_UNSUPPORTED')
    expect(a.error?.explanation).toContain('not configured')
    const odd = fake({ remote: ok('/srv/git/app.git\n') })
    const b = await executePrCreate(parsePrCreate(base), ctx('r2'), { runner: odd.runner })
    expect(b.error?.code).toBe('E_UNSUPPORTED')
  })

  it('failure path: a repository outside the granted roots is E_DENIED', async () => {
    const { runner, calls } = fake()
    const result = await executePrCreate(parsePrCreate({ ...base, repo: '/elsewhere/repo' }), ctx('out'), { runner })
    expect(result.error?.code).toBe('E_DENIED')
    expect((result.before as { tier: number }).tier).toBe(3)
    expect(calls).toEqual([])
  })

  it('failure path: a secret in the title or body is refused and not echoed', async () => {
    const { runner, calls } = fake()
    const title = await executePrCreate(parsePrCreate({ ...base, title: `use ${TOKEN}` }), ctx('s1'), { runner })
    const body = await executePrCreate(parsePrCreate({ ...base, body: `key ${TOKEN}` }), ctx('s2', true), { runner })
    for (const result of [title, body]) {
      expect(result.error?.code).toBe('E_DENIED')
      expect(all(result)).not.toContain(TOKEN)
    }
    expect(calls).toEqual([])
  })

  it('failure path: gh create failing returns E_DENIED without leaking a token', async () => {
    const { runner } = fake({ create: { exitCode: 1, stdout: '', stderr: `GraphQL: not allowed ${TOKEN}` } })
    const result = await executePrCreate(parsePrCreate(base), ctx('boom'), { runner })
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe('E_DENIED')
    expect(result.error?.explanation).toContain('could not create')
    expect(all(result)).not.toContain(TOKEN)
  })

  it('failure path: a bad ref in the diff refuses before anything is created', async () => {
    const { runner, calls } = fake({ diff: { exitCode: 128, stdout: '', stderr: 'fatal: bad revision' } })
    const result = await executePrCreate(parsePrCreate(base), ctx('bad'), { runner })
    expect(result.ok).toBe(false)
    expect(created(calls)).toEqual([])
  })

  it('a token in the remote url is never returned', async () => {
    const { runner } = fake({ remote: ok(`https://user:${TOKEN}@github.com/acme/app.git\n`) })
    const result = await executePrCreate(parsePrCreate(base), ctx('tok', true), { runner })
    expect(result.ok).toBe(true)
    expect(all(result)).not.toContain(TOKEN)
    expect((result.after as { argv: string[] }).argv.join(' ')).not.toContain(TOKEN)
  })

  it('a retry with the same key does not create a second pull request', async () => {
    const { runner, calls } = fake()
    const tools = createGitTools({ runner })
    const args = { ...base }
    const first = await tools.prCreate.run(args, ctx('retry-1'))
    const second = await tools.prCreate.run(args, ctx('retry-1'))
    expect(created(calls)).toHaveLength(1)
    expect(second).toEqual(first)
  })

  it('an existing pull request for head and base is replayed, not duplicated', async () => {
    const { runner, calls } = fake({ list: ok('[{"url":"https://github.com/acme/app/pull/7","number":7}]') })
    const result = await executePrCreate(parsePrCreate(base), ctx('new-key'), { runner })
    expect(result.ok).toBe(true)
    expect(created(calls)).toEqual([])
    expect(result.after).toMatchObject({ created: false, existing: true, number: 7 })
    const listed = calls.find((command) => command.startsWith('gh pr list')) ?? ''
    expect(listed).toContain("'--head' 'feat/csv'")
    expect(listed).toContain("'--base' 'main'")
    expect(listed).toContain("'--json' 'url,number'")
    const preview = await executePrCreate(parsePrCreate(base), ctx('prev', true), { runner })
    expect(preview.after).toMatchObject({ would_create: false, existing_pr: { number: 7 } })
  })

  it('a call without an idempotency key is refused through the tool', async () => {
    const tools = createGitTools({ runner: fake().runner })
    const result = await tools.prCreate.run(base, ctx(undefined))
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe('E_UNSUPPORTED')
  })

  it('rejects arguments that do not match: missing base, newline title, unknown key', () => {
    expect(() => parsePrCreate({ ...base, base: undefined })).toThrow(ArgsError)
    expect(() => parsePrCreate({ ...base, title: 'a\nb' })).toThrow(ArgsError)
    expect(() => parsePrCreate({ ...base, fill: true })).toThrow(ArgsError)
    expect(() => parsePrCreate({ ...base, head: '--upload-pack=x' })).toThrow(ArgsError)
    expect(parsePrCreate(base).draft).toBe(true)
  })
})

describe('dev.git.pr_view', () => {
  it('reads a pull request by number and tags it untrusted', async () => {
    const { runner, calls } = fake()
    const result = await executePrView(parsePrView({ repo: REPO, number: 7 }), ctx(), { runner })
    expect(result.ok).toBe(true)
    expect((result.before as { tier: number }).tier).toBe(0)
    expect(result.after).toMatchObject({ number: 7, state: 'OPEN', draft: true, untrusted: true, source: 'tool_output' })
    expect(calls.find((command) => command.startsWith('gh pr view'))).toContain("'--json'")
  })

  it('reads by head branch through the tool without an idempotency key', async () => {
    const tools = createGitTools({ runner: fake().runner })
    const result = await tools.prView.run({ repo: REPO, head: 'feat/csv' }, ctx())
    expect(result.ok).toBe(true)
  })

  it('failure path: not found, missing gh and unauthenticated gh are refused', async () => {
    const notFound = fake({ view: { exitCode: 1, stdout: '', stderr: `no pull requests found ${TOKEN}` } })
    const a = await executePrView(parsePrView({ repo: REPO, number: 99 }), ctx(), { runner: notFound.runner })
    expect(a.ok).toBe(false)
    expect(all(a)).not.toContain(TOKEN)
    const missing = fake({ auth: { exitCode: 127, stdout: '' } })
    const b = await executePrView(parsePrView({ repo: REPO, number: 7 }), ctx(), { runner: missing.runner })
    expect(b.error?.code).toBe('E_UNSUPPORTED')
    const unauth = fake({ auth: { exitCode: 1, stdout: '' } })
    const c = await executePrView(parsePrView({ repo: REPO, number: 7 }), ctx(), { runner: unauth.runner })
    expect(c.error?.code).toBe('E_DENIED')
    const wrongHost = await executePrView(parsePrView({ repo: REPO, number: 7, host: 'other.example' }), ctx(), { runner: fake().runner })
    expect(wrongHost.error?.code).toBe('E_DENIED')
  })

  it('failure path: needs exactly one of number and head', () => {
    expect(() => parsePrView({ repo: REPO })).toThrow(ArgsError)
    expect(() => parsePrView({ repo: REPO, number: 1, head: 'x' })).toThrow(ArgsError)
  })
})

describe('gh runner environment and argv safety', () => {
  it('gh runs with prompts, pager and color off, and a title with shell characters stays data', async () => {
    const seen: string[] = []
    const exec = async (args: { command: string }): Promise<ToolResult> => {
      seen.push(args.command)
      const stdout = args.command.includes('remote get-url')
        ? 'git@github.com:acme/app.git\n'
        : args.command.includes('pr list')
          ? '[]'
          : args.command.includes('pr create')
            ? 'https://github.com/acme/app/pull/9\n'
            : ''
      return { ok: true, dry_run: false, before: null, after: { stdout, stderr: '', exit_code: 0 }, undo_handle: null, undo_unavailable_reason: 'x' }
    }
    const runner = createShellRunner(exec as never)
    const nasty = "Why? $(touch /etc/x) `id` -f '*' ; rm -rf /"
    const result = await executePrCreate(parsePrCreate({ ...base, title: nasty, body: 'line one\n/etc/passwd' }), ctx('env', false, { triggers: ['glob_delete', 'path_outside_root'] }), { runner })
    // The `?`/`*` read as a glob and the `$(...)` as a path the policy cannot resolve: both raises, both clicked.
    expect(result.ok).toBe(true)
    const gh = seen.filter((command) => command.includes('gh '))
    expect(gh.length).toBeGreaterThanOrEqual(3)
    for (const command of gh) expect(command.startsWith(`${GH_ENV} gh `)).toBe(true)
    expect(GH_ENV).toBe('GH_PROMPT_DISABLED=1 GH_PAGER=cat NO_COLOR=1')
    const create = seen.find((command) => command.includes('gh pr create')) ?? ''
    expect(create).toContain(`'Why? $(touch /etc/x) \`id\` -f '\\''*'\\'' ; rm -rf /'`)
    expect(seen.some((command) => command.startsWith('GIT_PAGER=cat'))).toBe(true)
  })
})

describe('ADR-0011 grant', () => {
  const nasty = 'Why? a glob to the shell'

  it('a title the shell reads as a glob is tier 3 and needs the trigger and a click: no self-approval for gh', async () => {
    const { runner } = fake()
    const refused = await executePrCreate(parsePrCreate({ ...base, title: nasty }), ctx('g1', false, { triggers: [] }), { runner })
    expect(refused.error?.code).toBe('E_DENIED')
    expect(refused.error?.required_tier).toBe(3)
    expect(refused.error?.required_triggers).toEqual(['glob_delete'])
    const voice = await executePrCreate(parsePrCreate({ ...base, title: nasty }), ctx('g2', false, { triggers: ['glob_delete'], method: 'voice' }), { runner })
    expect(voice.error?.code).toBe('E_DENIED')
    expect(voice.error?.required_tier).toBe(3)
  })

  it('a grant below tier 2 is refused with required_tier, and a dry run reports it instead', async () => {
    const { runner } = fake()
    const live = await executePrCreate(parsePrCreate(base), ctx('g3', false, { tier: 1, method: 'auto' }), { runner })
    expect(live.error?.code).toBe('E_DENIED')
    expect(live.error?.required_tier).toBe(2)
    const dry = await createGitTools({ runner }).prCreate.run(base, ctx(undefined, true, { tier: 0, method: 'auto' }))
    expect(dry.ok).toBe(true)
    expect(dry.required_tier).toBe(2)
    expect(dry.required_triggers).toEqual([])
  })

  it('a repository outside the granted roots reports tier 3 on a dry run and is refused live', async () => {
    const { runner } = fake()
    const dry = await createGitTools({ runner }).prCreate.run({ ...base, repo: '/elsewhere/repo' }, ctx(undefined, true, { tier: 0, method: 'auto' }))
    expect(dry.required_tier).toBe(3)
    expect(dry.required_triggers).toEqual(['path_outside_root'])
  })

  it('reserved keys are rejected by the schema', () => {
    for (const key of ['roots', 'policy', 'allowed_tier', 'confirmed', 'org_domains', 'bin', 'grant']) {
      expect(() => parsePrCreate({ ...base, [key]: key === 'roots' ? ['/'] : true })).toThrow(ArgsError)
      expect(() => parsePrView({ repo: REPO, number: 1, [key]: true })).toThrow(ArgsError)
    }
  })
})

describe('helpers', () => {
  it('parses https, ssh and scp remotes and drops credentials', () => {
    expect(parseRemoteUrl('https://github.com/acme/app.git')).toEqual({ host: 'github.com', slug: 'acme/app' })
    expect(parseRemoteUrl('git@GitHub.com:acme/app.git')).toEqual({ host: 'github.com', slug: 'acme/app' })
    expect(parseRemoteUrl('ssh://git@ghe.example.com:2222/acme/app')).toEqual({ host: 'ghe.example.com', slug: 'acme/app' })
    expect(parseRemoteUrl(`https://u:${TOKEN}@github.com/acme/app`)).toEqual({ host: 'github.com', slug: 'acme/app' })
    expect(parseRemoteUrl('/srv/git/app.git')).toBeNull()
    expect(parseRemoteUrl('https://github.com/acme')).toBeNull()
  })

  it('sums numstat and counts a binary file with zero lines', () => {
    expect(parseNumstat('3\t1\ta\n-\t-\tb.png\n')).toMatchObject({ files: 2, insertions: 3, deletions: 1 })
    expect(parseNumstat('')).toMatchObject({ files: 0, insertions: 0, deletions: 0 })
  })
})
