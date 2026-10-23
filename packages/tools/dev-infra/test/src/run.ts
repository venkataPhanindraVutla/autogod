import { readFile, lstat } from 'node:fs/promises'
import { defineCapability, defineTool, grantRootedArgs, withGrantRoots, z, createLogger, type Logger, type ToolContext, type ToolDefinition, type ToolResult } from './deps.js'
import { storeCached, takeCached } from './cache.js'
import { resolveCwd, resolveReport } from './confine.js'
import { callShell, shellExecutor, shellOutput, type ShellExecutor } from './executor.js'
import { parseJestReport } from './parse-jest.js'
import { parsePytestReport } from './parse-pytest.js'
import { failed, settle, succeeded } from './result.js'

const FILTER = /^[A-Za-z0-9_./:=@+[\]-]+$/
const MAX_REPORT_BYTES = 2_000_000

export const TestRunArgsSchema = z.strictObject({
  runner: z.enum(['jest', 'pytest']),
  cwd: z.string().min(1),
  path: z.string().min(1),
  roots: z.array(z.string().min(1)).min(1),
  filter: z.string().min(1).max(200).optional(),
  timeout_ms: z.number().int().positive().max(600_000),
})

export type TestRunArgs = z.infer<typeof TestRunArgsSchema>

/**
 * Tier 1: a test run can write reports and caches, and dry_run is required.
 * path_outside_root is declared because `path` is the report file the policy
 * matcher reads. The tool also refuses a cwd outside `roots` itself.
 */
export const testRunCapability = defineCapability({
  id: 'dev.test.run',
  tier: 1,
  rungs: ['T0'],
  // The folder is not a lockfile importer, so this schema's zod identity
  // is not the one capability-spec compiled against. The schema stays on the tool.
  args: TestRunArgsSchema as never,
  dry_run: true,
  idempotency_key: 'dev.test.run',
  tier_escalation: [{ trigger: 'path_outside_root', raise_to: 3 }],
})

const cache = new Map<string, { fingerprint: string; result: ToolResult }>()

export function shellQuote(value: string): string | undefined {
  if (value.includes("'") || /[\0\n\r]/.test(value)) return undefined
  return `'${value}'`
}

export function safeFilter(filter: string | undefined): boolean {
  if (filter === undefined) return true
  if (!FILTER.test(filter)) return false
  if (filter.split('/').includes('..')) return false
  return true
}

export function jestCommand(report: string, filter?: string): string | undefined {
  const quoted = shellQuote(report)
  if (!quoted) return undefined
  let command = `jest --json --outputFile=${quoted}`
  if (filter !== undefined) {
    const quotedFilter = shellQuote(filter)
    if (!quotedFilter) return undefined
    command += ` -- ${quotedFilter}`
  }
  return command
}

export function pytestCommand(report: string, filter?: string): string | undefined {
  const quoted = shellQuote(report)
  if (!quoted) return undefined
  let command = `pytest --junitxml=${quoted}`
  if (filter !== undefined) {
    const quotedFilter = shellQuote(filter)
    if (!quotedFilter) return undefined
    command += ` ${quotedFilter}`
  }
  return command
}

async function readReport(file: string): Promise<string | 'missing' | 'denied' | 'too-big'> {
  try {
    const stat = await lstat(file)
    if (!stat.isFile()) return 'missing'
    if (stat.size > MAX_REPORT_BYTES) return 'too-big'
    return await readFile(file, 'utf8')
  } catch (error) {
    const code = typeof error === 'object' && error !== null && 'code' in error ? (error as { code?: unknown }).code : undefined
    if (code === 'EACCES' || code === 'EPERM') return 'denied'
    return 'missing'
  }
}

function finish(
  logger: Logger,
  dryRun: boolean,
  key: string | undefined,
  args: unknown,
  result: ReturnType<typeof failed>,
  store: boolean,
): ToolResult {
  const parsed = settle(logger, 'dev.test.run', result)
  storeCached(cache, dryRun, key, args, parsed, store)
  return parsed
}

export async function runTests(
  input: unknown,
  ctx: ToolContext,
  execute: ShellExecutor,
  logger?: Logger,
): Promise<ToolResult> {
  // T-025: the roots are the harness grant's; the call itself never names them.
  const args = TestRunArgsSchema.parse(withGrantRoots(input, ctx.grant))
  const log = logger ?? createLogger()
  const cached = takeCached(cache, ctx.dryRun, ctx.idempotencyKey, args)
  if (cached.kind === 'hit') return cached.result
  if (cached.kind === 'conflict') {
    return finish(log, ctx.dryRun, ctx.idempotencyKey, args, failed(ctx.dryRun, 'E_DENIED', 'idempotency key was already used with different arguments'), false)
  }

  const before = { runner: args.runner, cwd: args.cwd }
  if (!safeFilter(args.filter)) {
    return finish(log, ctx.dryRun, ctx.idempotencyKey, args, failed(ctx.dryRun, 'E_DENIED', 'the test filter is not a single safe token', before), true)
  }

  const cwd = await resolveCwd(args.roots, args.cwd)
  if (cwd === 'not-directory') {
    return finish(log, ctx.dryRun, ctx.idempotencyKey, args, failed(ctx.dryRun, 'E_UNSUPPORTED', 'cwd is not a directory', before), true)
  }
  if (cwd === 'outside') {
    return finish(log, ctx.dryRun, ctx.idempotencyKey, args, failed(ctx.dryRun, 'E_DENIED', 'the path is outside the granted roots', before), true)
  }
  const report = await resolveReport(cwd, args.path)
  if (report === 'missing-parent') {
    return finish(log, ctx.dryRun, ctx.idempotencyKey, args, failed(ctx.dryRun, 'E_UNSUPPORTED', 'the report directory does not exist', before), true)
  }
  if (report === 'outside') {
    return finish(log, ctx.dryRun, ctx.idempotencyKey, args, failed(ctx.dryRun, 'E_DENIED', 'the path is outside the granted roots', before), true)
  }

  const command = args.runner === 'jest' ? jestCommand(report, args.filter) : pytestCommand(report, args.filter)
  if (!command) {
    return finish(log, ctx.dryRun, ctx.idempotencyKey, args, failed(ctx.dryRun, 'E_UNSUPPORTED', 'the report path cannot be quoted', before), true)
  }

  if (ctx.dryRun) {
    return finish(
      log,
      true,
      ctx.idempotencyKey,
      args,
      succeeded(true, before, { runner: args.runner, path: report, command }, 'dry run applies nothing'),
      true,
    )
  }
  if (!ctx.idempotencyKey) {
    return finish(log, false, undefined, args, failed(false, 'E_UNSUPPORTED', 'a mutation requires an idempotency key on the call', before), false)
  }
  if (ctx.signal?.aborted) {
    return finish(log, false, ctx.idempotencyKey, args, failed(false, 'E_TIMEOUT', 'the deadline elapsed before the runner started', before), false)
  }

  const ran = await callShell(execute, command, cwd, [cwd, ...args.roots], args.timeout_ms, ctx.signal, log)
  if (!ran.ok && ran.error) {
    return finish(log, false, ctx.idempotencyKey, args, failed(false, ran.error.code, ran.error.explanation, before), true)
  }
  if (!shellOutput(ran)) {
    return finish(log, false, ctx.idempotencyKey, args, failed(false, 'E_UNSUPPORTED', 'the test runner did not return a result', before), true)
  }

  const text = await readReport(report)
  if (text === 'denied') {
    return finish(log, false, ctx.idempotencyKey, args, failed(false, 'E_DENIED', 'permission was refused', before), true)
  }
  if (text === 'too-big') {
    return finish(log, false, ctx.idempotencyKey, args, failed(false, 'E_UNSUPPORTED', 'the report exceeds the parse limit', before), true)
  }
  if (text === 'missing') {
    return finish(log, false, ctx.idempotencyKey, args, failed(false, 'E_UNSUPPORTED', 'the runner did not write a machine-readable report', before), true)
  }
  const parsed = args.runner === 'jest' ? parseJestReport(text) : parsePytestReport(text)
  if (!parsed) {
    const explanation = args.runner === 'jest' ? 'the jest report is not machine-readable JSON' : 'the pytest report is not junit XML'
    return finish(log, false, ctx.idempotencyKey, args, failed(false, 'E_UNSUPPORTED', explanation, before), true)
  }
  return finish(
    log,
    false,
    ctx.idempotencyKey,
    args,
    succeeded(false, before, { runner: args.runner, ...parsed }, 'a test run does not restore the worktree'),
    true,
  )
}

const toolArgs = {
  parse(input: unknown): TestRunArgs {
    return TestRunArgsSchema.parse(input)
  },
  toJSONSchema(): Record<string, unknown> {
    return z.toJSONSchema(TestRunArgsSchema) as Record<string, unknown>
  },
}

export function createTestRun(execute: ShellExecutor = shellExecutor, logger?: Logger): ToolDefinition {
  return defineTool({
    id: testRunCapability.id,
    description: 'Run jest or pytest and parse the machine-readable report file. Stdout is not the report.',
    tier: testRunCapability.tier,
    rungs: testRunCapability.rungs,
    dry_run: testRunCapability.dry_run,
    idempotency_key: testRunCapability.idempotency_key ?? 'dev.test.run',
    tier_escalation: testRunCapability.tier_escalation,
    args: grantRootedArgs(toolArgs),
    async run(args, ctx) {
      return runTests(args, ctx, execute, logger)
    },
  })
}

export const testRun = createTestRun()
