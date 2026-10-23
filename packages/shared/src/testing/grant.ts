import type { Grant, ToolContext, ToolResultBody } from '../kit/types.js'

/**
 * A grant for a test that calls a tool directly, the way the executor would after the user approved
 * the node. Defaults to the strongest honest grant a test needs: tier 3 by a click, with no trigger
 * approved. Override `tier`, `triggers`, `method` and `roots` to prove a refusal.
 */
export function testGrant(overrides: Partial<Grant> = {}): Grant {
  return {
    tier: 3,
    triggers: [],
    method: 'click',
    roots: [],
    org_domains: [],
    task_id: 'task-test',
    node_id: 'node-test',
    ...overrides,
  }
}

interface Runnable {
  run(args: unknown, ctx: ToolContext): Promise<ToolResultBody>
  args?: { parse(input: unknown): unknown; toJSONSchema(): Record<string, unknown> }
}

function splitRoots(input: unknown): { roots: string[] | undefined; rest: unknown } {
  if (typeof input !== 'object' || input === null || Array.isArray(input) || !('roots' in input)) return { roots: undefined, rest: input }
  const { roots, ...rest } = input as { roots?: unknown }
  return { roots: Array.isArray(roots) ? roots.filter((root): root is string => typeof root === 'string') : [], rest }
}

/**
 * Test helper for tools that take their roots from the grant (T-025). A test may still name `roots` beside the other
 * arguments: `args.parse` validates the rest and carries the roots along, and `run` turns them into the call's grant,
 * the way the executor grants a node, unless the test passed its own grant. Production calls go through the kit,
 * which refuses `roots` in arguments outright.
 */
export function grantingRoots<T extends Runnable>(tool: T, overrides: Partial<Grant> = {}): T {
  const args = tool.args
  return {
    ...tool,
    ...(args
      ? {
          args: {
            ...args,
            parse(input: unknown): unknown {
              const { roots, rest } = splitRoots(input)
              const parsed = args.parse(rest)
              return roots === undefined || typeof parsed !== 'object' || parsed === null ? parsed : { ...parsed, roots }
            },
          },
        }
      : {}),
    run(input: unknown, ctx: ToolContext): Promise<ToolResultBody> {
      const { roots, rest } = splitRoots(input)
      if (ctx.grant || roots === undefined) return tool.run(rest, ctx)
      return tool.run(rest, { ...ctx, grant: testGrant({ roots, ...overrides }) })
    },
  }
}

/**
 * The same for a tool's run function called directly, `fn(input, ctx, ...deps)`: roots named in `input` become the
 * call's grant unless the test passed one.
 */
export function rootsAsGrant<Rest extends unknown[], R>(
  fn: (input: unknown, ctx: ToolContext, ...rest: Rest) => R,
  overrides: Partial<Grant> = {},
): (input: unknown, ctx: ToolContext, ...rest: Rest) => R {
  return (input: unknown, ctx: ToolContext, ...rest: Rest): R => {
    const { roots, rest: args } = splitRoots(input)
    if (ctx.grant || roots === undefined) return fn(args, ctx, ...rest)
    return fn(args, { ...ctx, grant: testGrant({ roots, ...overrides }) }, ...rest)
  }
}
