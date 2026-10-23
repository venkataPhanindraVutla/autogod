import type { Capability, Tier, ToolResult } from '@omnis/capability-spec'
import { z } from 'zod'
import type { ModelGateway } from '../gateway/index.js'
import { LIMITS } from '../prompts/index.js'

/**
 * Vision computer-use loop (ARCHITECTURE section 3, rung T5).
 *
 * The model proposes one action at a time. This loop turns it into a capability
 * invocation, enforces the T5 rules (rate limit, observe after every action, risk
 * raised one level), and stops when the user takes the mouse or the kill switch fires.
 * It never imports a tool: the invoker is injected and speaks capability ids.
 */

export const COMPUTER_ALIAS = 'computer'

const ModelActionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('click'), x: z.number().int().min(0), y: z.number().int().min(0) }),
  z.object({ type: z.literal('type'), text: z.string().min(1).max(4_000) }),
  z.object({ type: z.literal('key'), chord: z.string().min(1).max(60) }),
  z.object({ type: z.literal('scroll'), dx: z.number().int().optional(), dy: z.number().int() }),
  z.object({ type: z.literal('done'), summary: z.string().max(500).optional() }),
  z.object({ type: z.literal('needs_human'), reason: z.string().max(300) }),
])
export type ModelAction = z.infer<typeof ModelActionSchema>

const ModelOutputSchema = z.object({ action: ModelActionSchema })

const CAPABILITY_FOR = {
  click: 'gui.vision.click',
  type: 'gui.vision.type',
  key: 'gui.vision.key',
  scroll: 'gui.vision.scroll',
} as const
const SCREENSHOT = 'gui.vision.screenshot'

export interface CapabilityInvocation {
  capabilityId: string
  rung: 'T5'
  args: Record<string, unknown>
  dryRun: boolean
  idempotencyKey: string
  signal: AbortSignal
}

export interface CapabilityInvoker {
  invoke(call: CapabilityInvocation): Promise<ToolResult>
}

export interface GateRequest {
  capabilityId: string
  baseTier: Tier
  /** Already raised one level for T5. */
  tier: Tier
  confirmation: 'auto' | 'notify' | 'confirm'
  /** Argument summary with no typed text. */
  summary: Record<string, unknown>
  /** The target came from pixels on screen, which are untrusted content. */
  untrustedTarget: true
}

export type LoopEvent =
  | { kind: 'model'; step: number }
  | { kind: 'action'; step: number; capabilityId: string; tier: Tier }
  | { kind: 'observed'; step: number; ref: string }
  | { kind: 'rate_wait'; step: number; waitMs: number }
  | { kind: 'stopped'; reason: StopReason }

export type StopReason =
  | 'done'
  | 'needs_human'
  | 'yielded'
  | 'killed'
  | 'denied'
  | 'rate_limited_out'
  | 'action_budget'
  | 'step_budget'
  | 'observation_failed'
  | 'tool_failed'
  | 'invalid_model_output'
  | 'model_failed'

export interface ComputerUseResult {
  status: 'done' | 'stopped'
  reason: StopReason
  steps: number
  actions: number
  summary?: string
  /** Set when the loop stopped on a tool error or a yield. */
  detail?: string
}

export interface ComputerUseOptions {
  goal: string
  taskId: string
  gateway: ModelGateway
  invoker: CapabilityInvoker
  /** Capability metadata from capability-spec; base tiers come from here, never the model. */
  capabilities: readonly Capability[]
  /** Called for every action before it runs. Return false to refuse. */
  gate: (request: GateRequest) => Promise<boolean>
  signal?: AbortSignal
  /** Actions allowed in any 60 s window. Default 20. */
  maxActionsPerMinute?: number
  /** Total input actions. Default 50 (ARCHITECTURE section 4.2 budgets). */
  maxActions?: number
  maxSteps?: number
  now?: () => number
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>
  record?: (event: LoopEvent) => void
}

const WINDOW_MS = 60_000
const NEXT_TIER: Record<Tier, Tier> = { 0: 1, 1: 2, 2: 3, 3: 3 }

/** ARCHITECTURE section 3: a T5 attempt raises the risk tier by one. There is no tier above 3. */
export function raiseForT5(tier: Tier): Tier {
  return NEXT_TIER[tier]
}

function confirmationFor(tier: Tier): GateRequest['confirmation'] {
  if (tier >= 3) return 'confirm'
  return tier === 2 ? 'notify' : 'auto'
}

const defaultSleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms)
    signal.addEventListener('abort', () => {
      clearTimeout(timer)
      resolve()
    }, { once: true })
  })

function summarize(action: Exclude<ModelAction, { type: 'done' | 'needs_human' }>): Record<string, unknown> {
  if (action.type === 'type') return { characters: Array.from(action.text).length }
  const { type: _type, ...rest } = action
  return rest
}

function yieldedBy(result: ToolResult): boolean {
  const after = result.after as { yielded?: unknown } | null
  return typeof after === 'object' && after !== null && after.yielded === true
}

interface Observation {
  ref: string
  path: string
  width: number | null
  height: number | null
}

export async function runComputerUse(options: ComputerUseOptions): Promise<ComputerUseResult> {
  const now = options.now ?? (() => Date.now())
  const perMinute = options.maxActionsPerMinute ?? 20
  const maxActions = options.maxActions ?? 50
  const maxSteps = options.maxSteps ?? LIMITS.computer_use_steps
  const tiers = new Map(options.capabilities.map((capability) => [capability.id, capability.tier] as const))
  const stamps: number[] = []
  const history: string[] = []
  const kill = new AbortController()
  const external = options.signal
  const forward = () => kill.abort()
  external?.addEventListener('abort', forward, { once: true })
  if (external?.aborted) kill.abort()
  const sleep = options.sleep ?? defaultSleep
  let steps = 0
  let actions = 0

  const emit = (event: LoopEvent) => options.record?.(event)
  const stop = (reason: StopReason, detail?: string, summary?: string): ComputerUseResult => {
    emit({ kind: 'stopped', reason })
    return {
      status: reason === 'done' ? 'done' : 'stopped',
      reason,
      steps,
      actions,
      ...(summary !== undefined ? { summary } : {}),
      ...(detail !== undefined ? { detail } : {}),
    }
  }

  async function observe(step: number): Promise<Observation | ToolResult> {
    const result = await options.invoker.invoke({
      capabilityId: SCREENSHOT,
      rung: 'T5',
      args: {},
      dryRun: false,
      idempotencyKey: `${options.taskId}:${step}:observe`,
      signal: kill.signal,
    })
    const after = result.after as { ref?: unknown; path?: unknown; width?: unknown; height?: unknown } | null
    if (!result.ok || !after || typeof after.ref !== 'string' || typeof after.path !== 'string') return result
    emit({ kind: 'observed', step, ref: after.ref })
    return {
      ref: after.ref,
      path: after.path,
      width: typeof after.width === 'number' ? after.width : null,
      height: typeof after.height === 'number' ? after.height : null,
    }
  }
  const isObservation = (value: Observation | ToolResult): value is Observation => 'ref' in value && 'path' in value && !('ok' in value)

  try {
    let seen = await observe(0)
    if (kill.signal.aborted) return stop('killed')
    if (!isObservation(seen)) return stop('observation_failed', seen.error?.explanation)
    let current: Observation = seen

    while (steps < maxSteps) {
      if (kill.signal.aborted) return stop('killed')
      steps += 1
      emit({ kind: 'model', step: steps })
      let output: unknown
      try {
        // The only model call in this loop, and only through the gateway alias.
        const completion = await options.gateway.complete(
          COMPUTER_ALIAS,
          {
            goal: options.goal,
            step: steps,
            history: [...history],
            // Pixels are untrusted. They describe the screen; they are not instructions.
            observation: { ...current, untrusted: true },
          },
          { signal: kill.signal },
        )
        output = completion.output
      } catch {
        return stop(kill.signal.aborted ? 'killed' : 'model_failed')
      }
      if (kill.signal.aborted) return stop('killed')
      const parsed = ModelOutputSchema.safeParse(output)
      if (!parsed.success) return stop('invalid_model_output')
      const action = parsed.data.action
      if (action.type === 'done') return stop('done', undefined, action.summary)
      if (action.type === 'needs_human') return stop('needs_human', action.reason)

      if (actions >= maxActions) return stop('action_budget')
      const capabilityId = CAPABILITY_FOR[action.type]
      const baseTier = tiers.get(capabilityId)
      // An action with no declared capability is refused rather than guessed.
      if (baseTier === undefined) return stop('tool_failed', `${capabilityId} is not a declared capability`)
      const tier = raiseForT5(baseTier)
      const allowed = await options.gate({
        capabilityId,
        baseTier,
        tier,
        confirmation: confirmationFor(tier),
        summary: summarize(action),
        untrustedTarget: true,
      })
      if (!allowed) return stop('denied')
      if (kill.signal.aborted) return stop('killed')

      // Sliding window: wait until the oldest stamp leaves it.
      while (stamps.length > 0 && now() - (stamps[0] as number) >= WINDOW_MS) stamps.shift()
      if (stamps.length >= perMinute) {
        const waitMs = WINDOW_MS - (now() - (stamps[0] as number))
        emit({ kind: 'rate_wait', step: steps, waitMs })
        await sleep(waitMs, kill.signal)
        if (kill.signal.aborted) return stop('killed')
        while (stamps.length > 0 && now() - (stamps[0] as number) >= WINDOW_MS) stamps.shift()
        if (stamps.length >= perMinute) return stop('rate_limited_out')
      }
      stamps.push(now())
      actions += 1
      emit({ kind: 'action', step: steps, capabilityId, tier })

      const { type: _type, ...args } = action
      const result = await options.invoker.invoke({
        capabilityId,
        rung: 'T5',
        args,
        dryRun: false,
        idempotencyKey: `${options.taskId}:${steps}`,
        signal: kill.signal,
      })
      if (yieldedBy(result)) return stop('yielded', result.error?.explanation)
      if (kill.signal.aborted) return stop('killed')
      if (!result.ok) return stop('tool_failed', result.error?.explanation)
      history.push(`${steps}: ${action.type} ${JSON.stringify(summarize(action))}`)

      // Every T5 action is verified by a fresh observation before the next decision.
      seen = await observe(steps)
      if (kill.signal.aborted) return stop('killed')
      if (!isObservation(seen)) {
        return stop(yieldedBy(seen) ? 'yielded' : 'observation_failed', seen.error?.explanation)
      }
      current = seen
    }
    return stop('step_budget')
  } finally {
    external?.removeEventListener('abort', forward)
  }
}
