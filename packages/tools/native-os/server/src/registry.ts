import type { Grant, TriggerId } from '@omnis/shared'
import { register as registerApps } from './groups/apps.js'
import { register as registerAudio } from './groups/audio.js'
import { register as registerConnectivity } from './groups/connectivity.js'
import { register as registerDisplay } from './groups/display.js'
import { register as registerPower } from './groups/power.js'
import { register as registerUtilities } from './groups/utilities.js'

/**
 * Shape of `@omnis/shared` ToolDefinition. This package does not depend on
 * that workspace yet (the lockfile is integrator-owned), and the fields are
 * duplicated so a later `defineTool(...)` result is still assignable here.
 */
export interface NativeOsToolResult {
  ok: boolean
  dry_run: boolean
  before: unknown
  after: unknown
  undo_handle: string | null
  undo_unavailable_reason?: string
  error?: { code: 'E_UNSUPPORTED' | 'E_DENIED' | 'E_TIMEOUT' | 'E_PARTIAL'; explanation: string; required_tier?: 0 | 1 | 2 | 3; required_triggers?: TriggerId[] }
  required_tier?: 0 | 1 | 2 | 3
  required_triggers?: TriggerId[]
}

export interface NativeOsTool {
  id: string
  description: string
  tier: 0 | 1 | 2 | 3
  rungs: readonly string[]
  dry_run: boolean
  idempotency_key: string
  tier_escalation: readonly { trigger: string; raise_to: number }[]
  args: {
    parse(input: unknown): unknown
    toJSONSchema(): Record<string, unknown>
  }
  run(
    args: unknown,
    ctx: { dryRun: boolean; idempotencyKey: string | undefined; grant?: Grant | undefined; signal: AbortSignal | undefined },
  ): Promise<NativeOsToolResult>
}

export interface NativeOsServer {
  add(tool: NativeOsTool): void
}

export interface NativeOsRegistry {
  readonly tools: readonly NativeOsTool[]
}

/**
 * Wires every native-os group. T-101…T-105 and T-130 fill their own file.
 * T-100 does not register those capabilities, so a fresh registry is empty.
 */
export function registerNativeOs(server: NativeOsServer): void {
  registerAudio(server)
  registerDisplay(server)
  registerConnectivity(server)
  registerPower(server)
  registerApps(server)
  registerUtilities(server)
}

export function createNativeOsRegistry(): NativeOsRegistry {
  const tools: NativeOsTool[] = []
  const server: NativeOsServer = {
    add(tool) {
      if (tools.some((existing) => existing.id === tool.id)) {
        throw new Error('duplicate tool id')
      }
      tools.push(tool)
    },
  }
  registerNativeOs(server)
  return { tools }
}
