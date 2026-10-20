import { defineTool } from './define-tool.js'
import type { ToolResultBody } from './types.js'

const echoArgs = {
  parse(input: unknown): { text: string } {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) {
      throw new Error('example.echo arguments must be an object')
    }
    const text = (input as { text?: unknown }).text
    if (typeof text !== 'string') {
      throw new Error('example.echo requires a string text')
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

function readOnly(text: string, dryRun: boolean): ToolResultBody {
  return {
    ok: true,
    dry_run: dryRun,
    before: null,
    after: { text },
    undo_handle: null,
    undo_unavailable_reason: 'read-only echo has nothing to undo',
  }
}

/** Read-only stub used to prove the kit. It does not touch the filesystem. */
export const exampleEcho = defineTool({
  id: 'example.echo',
  description: 'Echo a string. Read-only kit stub.',
  tier: 0,
  rungs: ['T0'],
  dry_run: false,
  idempotency_key: 'example.echo:declared',
  args: echoArgs,
  async run(args, ctx) {
    const { text } = args as { text: string }
    if (text === 'unsupported') {
      return {
        ok: false,
        dry_run: ctx.dryRun,
        before: null,
        after: null,
        undo_handle: null,
        undo_unavailable_reason: 'read-only echo has nothing to undo',
        error: {
          code: 'E_UNSUPPORTED',
          explanation: 'example.echo cannot echo the sentinel "unsupported"',
        },
      }
    }
    return readOnly(text, ctx.dryRun)
  },
})
