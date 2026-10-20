import { createLogger } from '@omnis/shared'
import { defineStubTool, logOutcome, toolFailure, toolResult, type StubDeps } from './define.js'

const UNDO = 'read-only echo has nothing to undo'

const echoArgs = {
  parse(input: unknown): { text: string } {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) {
      throw new Error('stub.echo arguments must be an object')
    }
    const text = (input as { text?: unknown }).text
    if (typeof text !== 'string') {
      throw new Error('stub.echo requires a string text')
    }
    return { text }
  },
  toJSONSchema(): Record<string, unknown> {
    return {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
      additionalProperties: false,
    }
  },
}

export function createEchoTool(deps?: StubDeps) {
  const logger = deps?.logger ?? createLogger()
  return defineStubTool({
    id: 'stub.echo',
    description: 'Echo a string. Read-only stub.',
    tier: 0,
    rungs: ['T0'],
    dry_run: false,
    idempotency_key: 'stub.echo:declared',
    args: echoArgs,
    async run(args, ctx) {
      const { text } = args as { text: string }
      if (text === 'unsupported') {
        logOutcome(logger, 'stub.echo', false, 'E_UNSUPPORTED')
        return toolFailure(
          ctx.dryRun,
          'E_UNSUPPORTED',
          'stub.echo cannot echo the sentinel "unsupported"',
          UNDO,
        )
      }
      logOutcome(logger, 'stub.echo', true)
      return toolResult({
        ok: true,
        dry_run: ctx.dryRun,
        before: null,
        after: { text },
        undo_handle: null,
        undo_unavailable_reason: UNDO,
      })
    },
  })
}

export const echoTool = createEchoTool()
