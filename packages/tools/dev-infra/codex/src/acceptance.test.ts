import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { beforeAll, afterEach, describe, expect, it } from 'vitest'
import { createId, createLogger, type ToolContext } from './deps.js'
import {
  IdeOpenArgsSchema,
  astGrepArgs,
  codexExecCapability,
  createAstGrepEngine,
  createCodexExec as raw_createCodexExec,
  createIdeOpen as raw_createIdeOpen,
  disconnectedIde,
  createRefactor as raw_createRefactor,
  createSearchReplace as raw_createSearchReplace,
  devRefactor as raw_devRefactor,
  ideOpen as raw_ideOpen,
  ideOpenCapability,
  refactorCapability,
  rgArgs,
  searchReplace as raw_searchReplace,
  searchReplaceCapability,
  systemIde,
  type CodexWorker,
  type IdeLauncher,
  type RenameEngine,
} from './index.js'
import { grantingRoots } from '../../../../shared/src/testing/grant.js'

// T-025: these tests name roots beside the arguments; the helper turns them into the grant, as the executor does.
const createCodexExec = (...a: Parameters<typeof raw_createCodexExec>) => grantingRoots(raw_createCodexExec(...a))
const createIdeOpen = (...a: Parameters<typeof raw_createIdeOpen>) => grantingRoots(raw_createIdeOpen(...a))
const createRefactor = (...a: Parameters<typeof raw_createRefactor>) => grantingRoots(raw_createRefactor(...a))
const createSearchReplace = (...a: Parameters<typeof raw_createSearchReplace>) => grantingRoots(raw_createSearchReplace(...a))
const devRefactor = grantingRoots(raw_devRefactor)
const ideOpen = grantingRoots(raw_ideOpen)
const searchReplace = grantingRoots(raw_searchReplace)
import { lspRename } from './lsp.js'
import { symbolAt } from './refactor-apply.js'
import type { RgRunner } from './ripgrep.js'
import { PTY_TESTS, useHelperPty } from '../../shell/src/testing/helper-binary.js'

// T-127: the PTY comes from the compiled helper, not /usr/bin/python3.
// ADR-0010 §10: this suite compiles the Swift helper or drives the macOS-only dev shell, so it runs on macOS only.
beforeAll(async () => {
  if (!PTY_TESTS) return
  await useHelperPty()
}, 240_000)

const dirs: string[] = []

function scratch(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'omnis-codex-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

function live(key?: string): ToolContext {
  return { dryRun: false, idempotencyKey: key ?? createId('call'), signal: undefined }
}

function dry(): ToolContext {
  return { dryRun: true, idempotencyKey: createId('call'), signal: undefined }
}

function git(cwd: string, args: string[]): void {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' })
  if (result.status !== 0) throw new Error(result.stderr || 'git failed')
}

function recordingIde(): IdeLauncher & { opens: string[]; closed: string[] } {
  const opens: string[] = []
  const closed: string[] = []
  return {
    opens,
    closed,
    async open(input) {
      opens.push(input.project)
      return { ok: true, session: createId('ide') }
    },
    async close(session) {
      closed.push(session)
      return { ok: true }
    },
  }
}

/**
 * Stands in for the `rg` binary so acceptance tests do not depend on the host.
 * It walks the real temp tree, skips `.git` and names listed in `.gitignore`
 * (as ripgrep does inside a git repo), and answers in ripgrep's `--json` shape:
 * one `match` event per matching line with `absolute_offset` of the line and
 * byte `submatches` relative to that line.
 */
function fakeRg(): RgRunner & { calls: { cwd: string; pattern: string }[] } {
  const calls: { cwd: string; pattern: string }[] = []
  const walk = (dir: string, ignored: ReadonlySet<string>, out: string[]): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((l, r) => l.name.localeCompare(r.name))) {
      if (entry.name === '.git' || ignored.has(entry.name)) continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full, ignored, out)
      else if (entry.isFile()) out.push(full)
    }
  }
  return {
    calls,
    async search({ cwd, pattern }) {
      calls.push({ cwd, pattern })
      const ignoreFile = path.join(cwd, '.gitignore')
      const ignored = new Set(
        existsSync(ignoreFile)
          ? readFileSync(ignoreFile, 'utf8').split('\n').map((line) => line.trim()).filter((line) => line.length > 0)
          : [],
      )
      const files: string[] = []
      walk(cwd, ignored, files)
      const expression = new RegExp(pattern, 'g')
      const events: string[] = []
      for (const file of files) {
        const bytes = readFileSync(file)
        const lines = bytes.toString('utf8').split('\n')
        let offset = 0
        let found = false
        lines.forEach((line, index) => {
          const submatches = [...line.matchAll(expression)]
            .filter((hit) => hit[0].length > 0)
            .map((hit) => {
              const start = Buffer.byteLength(line.slice(0, hit.index), 'utf8')
              return { match: { text: hit[0] }, start, end: start + Buffer.byteLength(hit[0], 'utf8') }
            })
          if (submatches.length > 0) {
            found = true
            events.push(
              JSON.stringify({
                type: 'match',
                data: {
                  path: { text: `./${path.relative(cwd, file)}` },
                  lines: { text: `${line}\n` },
                  line_number: index + 1,
                  absolute_offset: offset,
                  submatches,
                },
              }),
            )
          }
          offset += Buffer.byteLength(line, 'utf8') + 1
        })
        if (found) events.push(JSON.stringify({ type: 'end', data: { path: { text: `./${path.relative(cwd, file)}` } } }))
      }
      return { ok: true, stdout: `${events.join('\n')}\n` }
    },
  }
}

function rgOnPath(): boolean {
  const names = process.platform === 'win32' ? ['rg.exe'] : ['rg']
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (dir.length === 0) continue
    for (const name of names) {
      try {
        accessSync(path.join(dir, name), constants.X_OK)
        return true
      } catch {
        // keep looking
      }
    }
  }
  return false
}

/** Shared by the fake-executor test and the opt-in real-`rg` test, so both assert the same behaviour. */
async function previewApplyUndo(runner: RgRunner | undefined): Promise<void> {
  // A fresh key per run: the tool's idempotency cache is process-wide and this helper runs twice.
  const applyKey = createId('search-apply')
  const root = scratch()
  const proj = path.join(root, 'proj')
  const journal = path.join(root, 'journal')
  mkdirSync(proj)
  mkdirSync(journal)
  git(proj, ['init', '-b', 'main'])
  writeFileSync(path.join(proj, '.gitignore'), 'secret.txt\n')
  writeFileSync(path.join(proj, 'secret.txt'), 'oldXAPI FILEBODYMARKER\n')
  writeFileSync(path.join(proj, 'src.ts'), 'alpha oldXAPI beta\noldXAPI\n')
  writeFileSync(path.join(proj, 'other.ts'), 'oldXAPI\n')
  const lines: string[] = []
  const tool = createSearchReplace(runner, createLogger((line) => lines.push(line)))
  const args = tool.args.parse({
    root: proj,
    roots: [root],
    pattern: 'old.API',
    replacement: 'newAPI',
    journal_dir: journal,
  })
  expect(rgArgs('old.API')).toEqual(['--json', '-n', '-e', 'old.API', '.'])
  expect(rgArgs('old.API')).not.toContain('-F')
  const preview = await tool.run(args, dry())
  expect(preview.ok).toBe(true)
  expect(preview.dry_run).toBe(true)
  expect(readFileSync(path.join(proj, 'src.ts'), 'utf8')).toBe('alpha oldXAPI beta\noldXAPI\n')
  expect(JSON.stringify(preview)).not.toContain('FILEBODYMARKER')
  expect(JSON.stringify(preview)).not.toContain('oldXAPI')
  expect(JSON.stringify(preview)).not.toContain('newAPI')
  const applied = await tool.run(args, live(applyKey))
  expect(applied.ok, JSON.stringify(applied.error)).toBe(true)
  expect(applied.undo_handle).toMatch(/^undo_/)
  expect(readFileSync(path.join(proj, 'src.ts'), 'utf8')).toBe('alpha newAPI beta\nnewAPI\n')
  expect(readFileSync(path.join(proj, 'other.ts'), 'utf8')).toBe('newAPI\n')
  expect(readFileSync(path.join(proj, 'secret.txt'), 'utf8')).toBe('oldXAPI FILEBODYMARKER\n')
  expect(JSON.stringify(applied)).not.toContain('FILEBODYMARKER')
  expect(lines.join('\n')).not.toContain('FILEBODYMARKER')
  expect(lines.join('\n')).not.toContain('oldXAPI')
  const replay = await tool.run(args, live(applyKey))
  expect(replay.undo_handle).toBe(applied.undo_handle)
  expect(readFileSync(path.join(proj, 'src.ts'), 'utf8')).toBe('alpha newAPI beta\nnewAPI\n')
  const undoArgs = tool.args.parse({
    root: proj,
    roots: [root],
    journal_dir: journal,
    undo_handle: applied.undo_handle,
  })
  const restored = await tool.run(undoArgs, live(createId('search-undo')))
  expect(restored.ok).toBe(true)
  expect(readFileSync(path.join(proj, 'src.ts'), 'utf8')).toBe('alpha oldXAPI beta\noldXAPI\n')
}

const SOURCE = 'function calculateTax() {\n  return "calculateTax"\n}\ncalculateTax()\n'
const RENAMED = 'function computeTax() {\n  return "calculateTax"\n}\ncomputeTax()\n'

describe.skipIf(!PTY_TESTS)('T-125 IDE refactor and Codex worker', () => {
  it('dev.ide.open keeps the capability contract', () => {
    expect(ideOpenCapability.id).toBe('dev.ide.open')
    expect(ideOpenCapability.tier).toBe(1)
    expect(ideOpenCapability.rungs).toEqual(['T0'])
    expect(ideOpenCapability.dry_run).toBe(true)
    expect(ideOpenCapability.idempotency_key).toBe('dev.ide.open')
    expect(ideOpenCapability.tier_escalation).toEqual([{ trigger: 'path_outside_root', raise_to: 3 }])
    expect(ideOpen.id).toBe('dev.ide.open')
    expect(ideOpenCapability.tier_escalation[0]?.raise_to).toBeGreaterThan(ideOpenCapability.tier)
  })

  it('dev.search.replace keeps the capability contract', () => {
    expect(searchReplaceCapability.id).toBe('dev.search.replace')
    expect(searchReplaceCapability.tier).toBe(1)
    expect(searchReplaceCapability.rungs).toEqual(['T0'])
    expect(searchReplaceCapability.dry_run).toBe(true)
    expect(searchReplaceCapability.idempotency_key).toBe('dev.search.replace')
    expect(searchReplaceCapability.tier_escalation).toEqual([{ trigger: 'path_outside_root', raise_to: 3 }])
    expect(searchReplace.id).toBe('dev.search.replace')
  })

  it('dev.code.refactor keeps the capability contract', () => {
    expect(refactorCapability.id).toBe('dev.code.refactor')
    expect(refactorCapability.tier).toBe(1)
    expect(refactorCapability.rungs).toEqual(['T0'])
    expect(refactorCapability.dry_run).toBe(true)
    expect(refactorCapability.idempotency_key).toBe('dev.code.refactor')
    expect(refactorCapability.tier_escalation).toEqual([{ trigger: 'path_outside_root', raise_to: 3 }])
    expect(devRefactor.id).toBe('dev.code.refactor')
  })

  it('dev.codex.exec keeps the capability contract', () => {
    expect(codexExecCapability.id).toBe('dev.codex.exec')
    expect(codexExecCapability.tier).toBe(1)
    expect(codexExecCapability.rungs).toEqual(['T0'])
    expect(codexExecCapability.dry_run).toBe(true)
    expect(codexExecCapability.idempotency_key).toBe('dev.codex.exec')
    expect(codexExecCapability.tier_escalation).toEqual([{ trigger: 'path_outside_root', raise_to: 3 }])
  })

  it('an argument cannot lower the tier', () => {
    const root = scratch()
    expect(IdeOpenArgsSchema.safeParse({ editor: 'code', project: root, roots: [root], tier: 0 }).success).toBe(false)
    expect(ideOpenCapability.tier).toBe(1)
    expect(searchReplaceCapability.tier).toBe(1)
    expect(refactorCapability.tier).toBe(1)
    expect(codexExecCapability.tier).toBe(1)
  })

  it('dev.ide.open dry_run does not launch and undo closes the fake session', async () => {
    const root = scratch()
    const project = path.join(root, 'proj')
    mkdirSync(project)
    const launcher = recordingIde()
    const tool = createIdeOpen(launcher)
    const previewArgs = tool.args.parse({ editor: 'code', project, roots: [root] })
    const preview = await tool.run(previewArgs, dry())
    expect(preview.ok).toBe(true)
    expect(preview.dry_run).toBe(true)
    expect(preview.undo_handle).toBeNull()
    expect(launcher.opens).toEqual([])
    expect(JSON.stringify(preview)).not.toContain(realpathSync(project))
    const opened = await tool.run(previewArgs, live('ide-open'))
    expect(opened.ok).toBe(true)
    expect(opened.undo_handle).toMatch(/^ide_/)
    expect(launcher.opens).toEqual([realpathSync(project)])
    const again = await tool.run(previewArgs, live('ide-open'))
    expect(again.undo_handle).toBe(opened.undo_handle)
    expect(launcher.opens).toEqual([realpathSync(project)])
    const undoArgs = tool.args.parse({
      editor: 'code',
      project,
      roots: [root],
      undo_handle: opened.undo_handle,
    })
    const closed = await tool.run(undoArgs, live('ide-undo'))
    expect(closed.ok).toBe(true)
    expect(launcher.closed).toEqual([opened.undo_handle])
  })

  it('dev.ide.open returns E_UNSUPPORTED when no IDE is connected', async () => {
    const root = scratch()
    const project = path.join(root, 'proj')
    mkdirSync(project)
    // Never the server's launcher here: it would open a real editor.
    const tool = createIdeOpen(disconnectedIde())
    const args = tool.args.parse({ editor: 'code', project, roots: [root] })
    const result = await tool.run(args, live())
    expect(result.ok).toBe(false)
    expect(result.error).toEqual({
      code: 'E_UNSUPPORTED',
      explanation: 'this build does not launch an IDE',
    })
    const sublime = tool.args.parse({ editor: 'sublime', project, roots: [root] })
    const unsupported = await tool.run(sublime, live())
    expect(unsupported.error?.code).toBe('E_UNSUPPORTED')
  })

  it('dev.ide.open on the system launcher: the editor is started on the project and the result says how to undo', async () => {
    const root = scratch()
    const project = path.join(root, 'proj')
    mkdirSync(project)
    const spawned: Array<{ command: string; args: readonly string[] }> = []
    const launcher = systemIde({
      info: { os: 'darwin', arch: 'arm64', env: { PATH: '/usr/bin' } } as never,
      spawn: async (command, args) => {
        spawned.push({ command, args })
        return { started: true, exitCode: 0 }
      },
    })
    const tool = createIdeOpen(launcher)
    const opened = await tool.run(tool.args.parse({ editor: 'code', project, roots: [root] }), live())
    expect(opened).toMatchObject({ ok: true, undo_handle: null, undo_unavailable_reason: 'the editor runs on its own; close its window to undo', after: { editor: 'code', project: 'proj' } })
    expect(spawned).toEqual([{ command: '/usr/bin/open', args: ['-b', 'com.microsoft.VSCode', realpathSync(project)] }])
  })

  it('dev.ide.open refuses a project outside the granted roots', async () => {
    const root = scratch()
    const outside = scratch()
    const launcher = recordingIde()
    const tool = createIdeOpen(launcher)
    const args = tool.args.parse({ editor: 'idea', project: outside, roots: [root] })
    const result = await tool.run(args, live())
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe('E_DENIED')
    expect(launcher.opens).toEqual([])
    expect(tool.tier).toBe(1)
  })

  it('dev.search.replace previews and applies with ripgrep', async () => {
    const runner = fakeRg()
    await previewApplyUndo(runner)
    // Each live or dry call searched the project root with the unmodified pattern.
    expect(runner.calls.length).toBeGreaterThan(0)
    expect(new Set(runner.calls.map((call) => call.pattern))).toEqual(new Set(['old.API']))
  })

  // Opt-in integration check against the host's real binary. Skipped, not passed,
  // when `rg` is not resolvable on PATH, so the suite never depends on host tools.
  it.skipIf(!rgOnPath())('dev.search.replace integration with real ripgrep (skipped when rg is not on PATH)', async () => {
    await previewApplyUndo(undefined)
  })

  it('search replace is idempotent when the pattern would match again', async () => {
    const root = scratch()
    const proj = path.join(root, 'proj')
    const journal = path.join(root, 'journal')
    mkdirSync(proj)
    mkdirSync(journal)
    writeFileSync(path.join(proj, 'a.txt'), 'a\n')
    const tool = createSearchReplace(fakeRg())
    const args = tool.args.parse({
      root: proj,
      roots: [root],
      pattern: 'a',
      replacement: 'a-a',
      journal_dir: journal,
    })
    const first = await tool.run(args, live('grow'))
    expect(first.ok).toBe(true)
    expect(readFileSync(path.join(proj, 'a.txt'), 'utf8')).toBe('a-a\n')
    const second = await tool.run(args, live('grow'))
    expect(second.undo_handle).toBe(first.undo_handle)
    expect(readFileSync(path.join(proj, 'a.txt'), 'utf8')).toBe('a-a\n')
  })

  it('dev.search.replace returns E_UNSUPPORTED when ripgrep is missing', async () => {
    const root = scratch()
    const proj = path.join(root, 'proj')
    mkdirSync(proj)
    writeFileSync(path.join(proj, 'a.txt'), 'oldAPI\n')
    const tool = createSearchReplace({
      async search() {
        return { ok: false, code: 'E_UNSUPPORTED', explanation: 'ripgrep is not installed' }
      },
    })
    const args = tool.args.parse({ root: proj, roots: [root], pattern: 'oldAPI', replacement: 'newAPI' })
    const result = await tool.run(args, live())
    expect(result.ok).toBe(false)
    expect(result.error).toEqual({ code: 'E_UNSUPPORTED', explanation: 'ripgrep is not installed' })
    expect(readFileSync(path.join(proj, 'a.txt'), 'utf8')).toBe('oldAPI\n')
  })

  it('Refactors use LSP or ast-grep, never text replace', async () => {
    const root = scratch()
    const proj = path.join(root, 'proj')
    const journal = path.join(root, 'journal')
    mkdirSync(proj)
    mkdirSync(journal)
    const file = path.join(proj, 'tax.ts')
    writeFileSync(file, SOURCE)
    const first = SOURCE.indexOf('calculateTax')
    const call = SOURCE.lastIndexOf('calculateTax')
    const stringAt = SOURCE.indexOf('"calculateTax"') + 1
    const astEngine: RenameEngine = {
      kind: 'ast-grep',
      async rename() {
        return {
          ok: true,
          edits: [
            { path: file, start: first, end: first + 12, kind: 'identifier' },
            { path: file, start: call, end: call + 12, kind: 'identifier' },
            { path: file, start: stringAt, end: stringAt + 12, kind: 'string' },
          ],
        }
      },
    }
    const tool = createRefactor(astEngine)
    const args = tool.args.parse({
      root: proj,
      roots: [root],
      file,
      line: 1,
      character: 10,
      new_name: 'computeTax',
      language: 'ts',
      journal_dir: journal,
    })
    expect(symbolAt(SOURCE, 1, 10)).toBe('calculateTax')
    expect(astGrepArgs('calculateTax', 'ts')).toEqual([
      'run',
      '--pattern',
      'calculateTax',
      '--lang',
      'ts',
      '--json=stream',
      '.',
    ])
    const preview = await tool.run(args, dry())
    expect(preview.ok).toBe(true)
    expect(preview.dry_run).toBe(true)
    expect(preview.after).toMatchObject({ engine: 'ast-grep' })
    expect(readFileSync(file, 'utf8')).toBe(SOURCE)
    const applied = await tool.run(args, live('refactor-ast'))
    expect(applied.ok).toBe(true)
    expect(readFileSync(file, 'utf8')).toBe(RENAMED)
    expect(JSON.stringify(applied)).not.toContain('calculateTax')
    expect(JSON.stringify(applied)).not.toContain('computeTax')

    const lspFile = path.join(proj, 'lsp.ts')
    writeFileSync(lspFile, SOURCE)
    const stub = path.join(root, 'stub.mjs')
    writeFileSync(stub, LSP_STUB)
    const lspTool = createRefactor({
      kind: 'lsp',
      rename(input) {
        return lspRename({
          command: process.execPath,
          args: [stub],
          root: input.root,
          relativeFile: input.relativeFile,
          line: input.line,
          character: input.character,
          newName: input.newName,
          text: input.text,
          language: input.language,
          signal: input.signal,
        })
      },
    })
    const lspArgs = lspTool.args.parse({
      root: proj,
      roots: [root],
      file: lspFile,
      line: 1,
      character: 10,
      new_name: 'computeTax',
      language: 'ts',
      journal_dir: journal,
    })
    const lspApplied = await lspTool.run(lspArgs, live('refactor-lsp'))
    expect(lspApplied.ok).toBe(true)
    expect(lspApplied.after).toMatchObject({ engine: 'lsp' })
    expect(readFileSync(lspFile, 'utf8')).toBe(RENAMED)

    const textEngine = createRefactor({
      kind: 'text' as 'lsp',
      async rename() {
        return { ok: true, edits: [{ path: file, start: 0, end: 1 }] }
      },
    })
    const refused = await textEngine.run(args, live('refactor-text'))
    expect(refused.ok).toBe(false)
    expect(refused.error).toEqual({
      code: 'E_UNSUPPORTED',
      explanation: 'refactors use LSP or ast-grep, never text replace',
    })
    const applySource = readFileSync(path.join(import.meta.dirname, 'refactor-apply.ts'), 'utf8')
    expect(applySource).not.toMatch(/replaceAll/)
  })

  it('dev.code.refactor returns E_UNSUPPORTED when no engine is installed', async () => {
    const root = scratch()
    const proj = path.join(root, 'proj')
    mkdirSync(proj)
    const file = path.join(proj, 'tax.ts')
    writeFileSync(file, SOURCE)
    const tool = createRefactor(
      createAstGrepEngine({
        async run() {
          return { ok: false, missing: true }
        },
      }),
    )
    const args = tool.args.parse({
      root: proj,
      roots: [root],
      file,
      line: 1,
      character: 10,
      new_name: 'computeTax',
      language: 'ts',
    })
    const result = await tool.run(args, live())
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe('E_UNSUPPORTED')
    expect(result.error?.explanation).toContain('ast-grep')
    expect(readFileSync(file, 'utf8')).toBe(SOURCE)
  })

  it('Codex worker can write only inside its worktree', async () => {
    const root = scratch()
    const repo = path.join(root, 'repo')
    const wt = path.join(root, 'wt')
    const outside = path.join(root, 'outside')
    const journal = path.join(root, 'journal')
    mkdirSync(repo)
    mkdirSync(outside)
    mkdirSync(journal)
    git(repo, ['init', '-b', 'main'])
    git(repo, ['config', 'user.email', 'dev@example.com'])
    git(repo, ['config', 'user.name', 'Dev'])
    writeFileSync(path.join(repo, 'README'), 'init\n')
    git(repo, ['add', 'README'])
    git(repo, ['-c', 'commit.gpgsign=false', 'commit', '-m', 'init'])
    git(repo, ['worktree', 'add', '--detach', wt])
    symlinkSync(outside, path.join(wt, 'link'))
    writeFileSync(path.join(outside, 'secret.txt'), 'keep\n')
    const lines: string[] = []
    let calls = 0
    const worker: CodexWorker = {
      async propose() {
        calls += 1
        if (calls === 1) {
          return {
            ok: true,
            edits: [
              { path: 'src/note.ts', contents: 'FILEBODYMARKER\n' },
              { path: '../outside/secret.txt', contents: 'pwned\n' },
            ],
          }
        }
        return { ok: true, edits: [{ path: 'src/note.ts', contents: 'FILEBODYMARKER\n' }] }
      },
    }
    const tool = createCodexExec(worker, createLogger((line) => lines.push(line)))
    const denied = await tool.run(
      tool.args.parse({
        worktree: wt,
        roots: [root],
        task: 'write TASKMARKER',
        journal_dir: journal,
      }),
      live('codex-deny'),
    )
    expect(denied.ok).toBe(false)
    expect(denied.error?.code).toBe('E_DENIED')
    expect(denied.error?.explanation).toBe('an edit is outside the git worktree')
    expect(readFileSync(path.join(outside, 'secret.txt'), 'utf8')).toBe('keep\n')
    expect(existsSync(path.join(wt, 'src', 'note.ts'))).toBe(false)
    const linkTool = createCodexExec({
      async propose() {
        return { ok: true, edits: [{ path: 'link/pwned.txt', contents: 'nope\n' }] }
      },
    })
    const linkDenied = await linkTool.run(
      linkTool.args.parse({
        worktree: wt,
        roots: [root],
        task: 'write through the link TASKMARKER',
        journal_dir: journal,
      }),
      live('codex-link'),
    )
    expect(linkDenied.error?.code).toBe('E_DENIED')
    expect(existsSync(path.join(outside, 'pwned.txt'))).toBe(false)
    const goodArgs = tool.args.parse({
      worktree: wt,
      roots: [root],
      task: 'write the note TASKMARKER',
      journal_dir: journal,
    })
    const good = await tool.run(goodArgs, dry())
    expect(good.ok).toBe(true)
    expect(good.dry_run).toBe(true)
    expect(existsSync(path.join(wt, 'src', 'note.ts'))).toBe(false)
    const written = await tool.run(goodArgs, live('codex-write'))
    expect(written.ok).toBe(true)
    expect(written.undo_handle).toMatch(/^undo_/)
    expect(readFileSync(path.join(wt, 'src', 'note.ts'), 'utf8')).toBe('FILEBODYMARKER\n')
    expect(JSON.stringify(written)).not.toContain('FILEBODYMARKER')
    expect(JSON.stringify(written)).not.toContain('TASKMARKER')
    expect(lines.join('\n')).not.toContain('FILEBODYMARKER')
    expect(lines.join('\n')).not.toContain('TASKMARKER')
    const hashed = createHash('sha256').update('FILEBODYMARKER\n').digest('hex')
    expect(JSON.stringify(written)).toContain(hashed)
    const undo = await tool.run(
      tool.args.parse({
        worktree: wt,
        roots: [root],
        journal_dir: journal,
        undo_handle: written.undo_handle,
      }),
      live('codex-undo'),
    )
    expect(undo.ok).toBe(true)
    expect(existsSync(path.join(wt, 'src', 'note.ts'))).toBe(false)
  }, 30_000)

  it('dev.codex.exec returns E_UNSUPPORTED when the directory is not a worktree', async () => {
    const root = scratch()
    const plain = path.join(root, 'plain')
    mkdirSync(plain)
    let called = false
    const tool = createCodexExec({
      async propose() {
        called = true
        return { ok: true, edits: [] }
      },
    })
    const result = await tool.run(tool.args.parse({ worktree: plain, roots: [root], task: 'do not run' }), live())
    expect(result.ok).toBe(false)
    expect(result.error).toEqual({
      code: 'E_UNSUPPORTED',
      explanation: 'the directory is not a git worktree',
    })
    expect(called).toBe(false)
  }, 20_000)

  it('sources do not import the harness or a model SDK', () => {
    const sources = readdirSync(import.meta.dirname).filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))
    expect(sources.length).toBeGreaterThan(0)
    for (const name of sources) {
      const text = readFileSync(path.join(import.meta.dirname, name), 'utf8')
      expect(text, name).not.toMatch(/@omnis\/harness/)
      expect(text, name).not.toMatch(/openai/)
      expect(text, name).not.toMatch(/files-media/)
    }
    const worktree = readFileSync(path.join(import.meta.dirname, 'worktree.ts'), 'utf8')
    expect(worktree).toContain('executeShell')
    expect(worktree).not.toContain('openpty')
    const ide = readFileSync(path.join(import.meta.dirname, 'ide.ts'), 'utf8')
    expect(ide).not.toContain('child_process')
  })
})

const LSP_STUB = `
let buf = Buffer.alloc(0)
process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk])
  while (true) {
    const headerEnd = buf.indexOf('\\r\\n\\r\\n')
    if (headerEnd < 0) return
    const header = buf.subarray(0, headerEnd).toString('utf8')
    const match = /Content-Length:\\s*(\\d+)/i.exec(header)
    if (!match) return
    const length = Number(match[1])
    const start = headerEnd + 4
    if (buf.length < start + length) return
    const body = JSON.parse(buf.subarray(start, start + length).toString('utf8'))
    buf = buf.subarray(start + length)
    handle(body)
  }
})
function send(obj) {
  const payload = Buffer.from(JSON.stringify(obj))
  process.stdout.write('Content-Length: ' + payload.length + '\\r\\n\\r\\n')
  process.stdout.write(payload)
}
function handle(msg) {
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { capabilities: { renameProvider: true } } })
  } else if (msg.method === 'textDocument/rename') {
    const uri = msg.params.textDocument.uri
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        changes: {
          [uri]: [
            { range: { start: { line: 0, character: 9 }, end: { line: 0, character: 21 } }, newText: msg.params.newName },
            { range: { start: { line: 3, character: 0 }, end: { line: 3, character: 12 } }, newText: msg.params.newName },
          ],
        },
      },
    })
  } else if (msg.method === 'shutdown') {
    send({ jsonrpc: '2.0', id: msg.id, result: null })
  }
}
`
