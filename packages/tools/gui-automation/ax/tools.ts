import type { ToolResult } from '@omnis/capability-spec'
import { callHelper, createIdempotencyCache, failed, type GuiHelper, type GuiTool, type GuiToolContext } from '../helper.js'
import {
  FindArgsSchema,
  RefArgsSchema,
  SetValueArgsSchema,
  findCapability,
  pressCapability,
  readValueCapability,
  setValueCapability,
} from './capabilities.js'

function invalid(ctx: GuiToolContext): ToolResult {
  return failed(ctx.dryRun, 'E_UNSUPPORTED', 'the arguments do not match the capability')
}

/** No model calls and no policy here. The helper does the AX work; this layer validates and reads back. */
export function createAxTools(deps: { helper: GuiHelper }): GuiTool[] {
  const { helper } = deps
  const cache = createIdempotencyCache()

  const find: GuiTool = {
    capability: findCapability,
    async run(args, ctx) {
      const parsed = FindArgsSchema.safeParse(args)
      if (!parsed.success) return invalid(ctx)
      const { app, role, title, limit } = parsed.data
      const params: Record<string, string> = { app }
      if (role) params.role = role
      if (title) params.title = title
      if (limit) params.limit = String(limit)
      return callHelper(helper, 'gui.ax.find', params, false)
    },
  }

  const readValue: GuiTool = {
    capability: readValueCapability,
    async run(args, ctx) {
      const parsed = RefArgsSchema.safeParse(args)
      if (!parsed.success) return invalid(ctx)
      return callHelper(helper, 'gui.ax.read_value', { ref: parsed.data.ref }, false)
    },
  }

  const press: GuiTool = {
    capability: pressCapability,
    async run(args, ctx) {
      const parsed = RefArgsSchema.safeParse(args)
      if (!parsed.success) return invalid(ctx)
      const cached = cache.get(ctx.idempotencyKey)
      if (cached) return cached
      const result = await callHelper(helper, 'gui.ax.press', { ref: parsed.data.ref }, ctx.dryRun)
      if (!ctx.dryRun) cache.put(ctx.idempotencyKey, result)
      return result
    },
  }

  const setValue: GuiTool = {
    capability: setValueCapability,
    async run(args, ctx) {
      const parsed = SetValueArgsSchema.safeParse(args)
      if (!parsed.success) return invalid(ctx)
      const cached = cache.get(ctx.idempotencyKey)
      if (cached) return cached
      const { ref, value } = parsed.data
      const result = await callHelper(helper, 'gui.ax.set_value', { ref, value }, ctx.dryRun)
      if (!result.ok || ctx.dryRun) return result
      // Read back what the app now holds. The text is compared here and never returned.
      const back = await callHelper(helper, 'gui.ax.read_value', { ref }, false)
      if (back.ok) {
        const held = (back.after as { value?: unknown } | null)?.value
        if (held !== value) {
          return failed(false, 'E_PARTIAL', 'the app did not keep the value that was set', result.after)
        }
      } else if (back.error?.code !== 'E_DENIED') {
        return failed(false, 'E_PARTIAL', 'the value could not be read back to verify it', result.after)
      }
      cache.put(ctx.idempotencyKey, result)
      return result
    },
  }

  return [find, readValue, press, setValue]
}
