import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { ToolResult } from '@omnis/capability-spec'
import type { InputLock, InputLockLease } from '../input-lock/index.js'
import { callHelper, createIdempotencyCache, failed, type GuiHelper, type GuiTool, type GuiToolContext } from '../helper.js'
import {
  ClickArgsSchema,
  KeyArgsSchema,
  ScrollArgsSchema,
  TypeArgsSchema,
  clickCapability,
  keyCapability,
  screenshotCapability,
  scrollCapability,
  typeCapability,
} from './capabilities.js'

const TYPE_CHUNK = 32

export interface VisionDeps {
  helper: GuiHelper
  lock: InputLock
  /** Private directory for captures. Default: a new 0700 temp directory. */
  screenshotDir?: string
  /** Captures kept on disk. Older ones are deleted (ARCHITECTURE section 6: rotated). */
  keepScreenshots?: number
}

function invalid(ctx: GuiToolContext): ToolResult {
  return failed(ctx.dryRun, 'E_UNSUPPORTED', 'the arguments do not match the capability')
}

function yielded(lease: InputLockLease): ToolResult {
  return failed(
    false,
    'E_DENIED',
    'the user took control, so the action stopped and the input lock was released',
    { yielded: true, reason: lease.yieldReason },
  )
}

export function createVisionTools(deps: VisionDeps): GuiTool[] {
  const { helper, lock } = deps
  const keep = deps.keepScreenshots ?? 10
  const cache = createIdempotencyCache()
  let dir = deps.screenshotDir
  const captures: string[] = []

  /**
   * Every real T5 action holds the Input Lock and checks it before each synthetic event.
   * `steps` returns the helper calls one at a time so a long type is interruptible.
   */
  async function act(
    ctx: GuiToolContext,
    steps: ReadonlyArray<{ method: string; params: Record<string, string> }>,
    shape: (result: ToolResult) => ToolResult = (result) => result,
  ): Promise<ToolResult> {
    const cached = cache.get(ctx.idempotencyKey)
    if (cached) return cached
    if (ctx.dryRun) {
      const preview = steps[0]
      if (!preview) return failed(true, 'E_UNSUPPORTED', 'nothing to do')
      const previewed = await callHelper(helper, preview.method, preview.params, true)
      return previewed.ok ? shape(previewed) : previewed
    }
    const got = await lock.acquire()
    if (!got.ok) {
      return failed(false, 'E_DENIED', got.reason === 'unsafe_dir' ? got.explanation : 'another owner holds the mouse and keyboard')
    }
    const { lease } = got
    try {
      let last: ToolResult | undefined
      for (const step of steps) {
        if (ctx.signal?.aborted) return failed(false, 'E_TIMEOUT', 'the action was cancelled')
        if (!(await lease.check())) return yielded(lease)
        last = await callHelper(helper, step.method, step.params, false)
        if (!last.ok) return last
      }
      if (!(await lease.check())) return yielded(lease)
      if (!last) return failed(false, 'E_UNSUPPORTED', 'nothing to do')
      const shaped = shape(last)
      cache.put(ctx.idempotencyKey, shaped)
      return shaped
    } finally {
      lease.release()
    }
  }

  const screenshot: GuiTool = {
    capability: screenshotCapability,
    async run(_args, ctx) {
      dir ??= mkdtempSync(path.join(tmpdir(), 'omnis-gui-'))
      const file = path.join(dir, `shot-${randomUUID()}.png`)
      const result = await callHelper(helper, 'gui.vision.screenshot', { path: file }, ctx.dryRun)
      if (!result.ok) return result
      const after = result.after as { width?: unknown; height?: unknown } | null
      if (!ctx.dryRun) {
        captures.push(file)
        while (captures.length > keep) rmSync(captures.shift() as string, { force: true })
      }
      // A reference only. The image never travels inline and is never logged.
      return {
        ...result,
        after: { ref: `shot:${path.basename(file, '.png')}`, path: file, width: after?.width ?? null, height: after?.height ?? null },
      }
    },
  }

  const click: GuiTool = {
    capability: clickCapability,
    async run(args, ctx) {
      const parsed = ClickArgsSchema.safeParse(args)
      if (!parsed.success) return invalid(ctx)
      const { x, y } = parsed.data
      return act(ctx, [{ method: 'gui.vision.click', params: { x: String(x), y: String(y) } }])
    },
  }

  const type: GuiTool = {
    capability: typeCapability,
    async run(args, ctx) {
      const parsed = TypeArgsSchema.safeParse(args)
      if (!parsed.success) return invalid(ctx)
      const chars = Array.from(parsed.data.text)
      const steps: Array<{ method: string; params: Record<string, string> }> = []
      for (let i = 0; i < chars.length; i += TYPE_CHUNK) {
        steps.push({ method: 'gui.vision.type', params: { text: chars.slice(i, i + TYPE_CHUNK).join('') } })
      }
      // The helper only saw the last chunk; report the whole count, never the text.
      return act(ctx, steps, (result) => ({ ...result, after: { characters: chars.length, typed: !ctx.dryRun } }))
    },
  }

  const key: GuiTool = {
    capability: keyCapability,
    async run(args, ctx) {
      const parsed = KeyArgsSchema.safeParse(args)
      if (!parsed.success) return invalid(ctx)
      return act(ctx, [{ method: 'gui.vision.key', params: { chord: parsed.data.chord } }])
    },
  }

  const scroll: GuiTool = {
    capability: scrollCapability,
    async run(args, ctx) {
      const parsed = ScrollArgsSchema.safeParse(args)
      if (!parsed.success) return invalid(ctx)
      const { dx = 0, dy } = parsed.data
      return act(ctx, [{ method: 'gui.vision.scroll', params: { dx: String(dx), dy: String(dy) } }])
    },
  }

  return [screenshot, click, type, key, scroll]
}
