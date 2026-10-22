/**
 * ADR-0011 tier probe. Before the user is asked anything, every node that can
 * mutate is dry-run once with a tier-0 grant. The tool reports the tier and
 * triggers it computes for those arguments (`required_tier`,
 * `required_triggers`); the node is then held to the higher of that and the
 * policy tier, and carries the union of both trigger sets. A dry run has no
 * effect, so the plan's arguments are safe to pass to it. The probe never
 * lowers a tier, and a probe that fails leaves the policy tier and says so.
 */
import { ToolResultSchema, type EscalationTrigger, type Tier } from '@omnis/capability-spec'
import { createLogger, type Logger } from '@omnis/shared'
import { evaluateGraph, PolicyContextSchema, type PolicyContext } from '../policy/index.js'
import { createTaintTracker } from '../taint/index.js'
import { probeGrant, legacyArgsFromGrant, reservedKeysIn } from './grant.js'
import type { TaskGraph } from './graph.js'
import type { TierFloor, ToolInvoker } from './run.js'
import type { CheckpointStore } from './store.js'

export interface NodeProbe {
  /** Set only when the tool's tier or triggers exceed the policy pass. */
  floor?: TierFloor
  /** Why the policy tier stands without the tool's answer. For the plan preview. */
  note?: string
}

export interface ProbeInput {
  taskId: string
  graph: TaskGraph
  context: PolicyContext
  invoke: ToolInvoker
  store?: Pick<CheckpointStore, 'loadTaint'>
  signal?: AbortSignal
  log?: Logger
}

export async function probeGraph(input: ProbeInput): Promise<Map<string, NodeProbe>> {
  const context = PolicyContextSchema.parse(input.context)
  const signal = input.signal ?? new AbortController().signal
  const log = input.log ?? createLogger()
  const pass = evaluateGraph(
    input.graph.nodes.map((node) => ({ id: node.id, capability: node.capability, args: node.args })),
    context,
  )
  const decisions = new Map(pass.decisions.map((decision) => [decision.nodeId, decision]))
  const taint = createTaintTracker({ fragments: true })
  if (input.store) taint.restore(input.store.loadTaint(input.taskId))
  const out = new Map<string, NodeProbe>()

  for (const node of input.graph.nodes) {
    const decision = decisions.get(node.id)
    if (!decision) continue
    const policyTier: Tier = node.risk_tier !== undefined && node.risk_tier > decision.tier ? node.risk_tier : decision.tier
    if (policyTier < 1 && node.capability.tier < 1) continue
    if (!node.capability.dry_run) {
      out.set(node.id, { note: 'the tool has no dry run, so the policy tier stands' })
      continue
    }
    if (reservedKeysIn(node.args).length > 0) continue
    const rung = node.capability.rungs[0]
    if (!rung || rung === 'T4' || rung === 'T5') {
      out.set(node.id, { note: 'a screen-driving tool is not probed, so the policy tier stands' })
      continue
    }
    if (policyTier >= 2 && taint.assess({ node: { id: node.id, capability: node.capability, args: node.args }, context }).tainted) {
      out.set(node.id, { note: 'the arguments are held for untrusted input, so the policy tier stands' })
      continue
    }
    if (signal.aborted) break
    const grant = probeGrant({ roots: context.roots, orgDomains: context.orgDomains, taskId: input.taskId, nodeId: node.id })
    let note: string | undefined
    try {
      const raw = await input.invoke.invoke({
        nodeId: node.id,
        capabilityId: node.capability.id,
        rung,
        args: legacyArgsFromGrant(node.args, grant, input.invoke.argKeys?.(node.capability.id), node.capability.tier),
        dryRun: true,
        idempotencyKey: null,
        grant,
        signal,
      })
      const parsed = ToolResultSchema.safeParse(raw)
      if (!parsed.success) {
        note = 'the dry run did not return a valid result, so the policy tier stands'
      } else {
        const result = parsed.data
        const reported = result.required_tier ?? result.error?.required_tier
        const triggers: EscalationTrigger[] = [...(result.required_triggers ?? result.error?.required_triggers ?? [])]
        const added = triggers.filter((item) => !decision.escalations.includes(item))
        if ((reported !== undefined && reported > policyTier) || added.length > 0) {
          out.set(node.id, {
            floor: {
              tier: reported !== undefined && reported > policyTier ? reported : policyTier,
              triggers: [...new Set([...decision.escalations, ...triggers])],
            },
          })
          continue
        }
        if (!result.ok && reported === undefined) note = 'the dry run was refused without a tier, so the policy tier stands'
      }
    } catch {
      note = 'the dry run failed, so the policy tier stands'
    }
    if (note) {
      log.info('executor.probe.unavailable', { nodeId: node.id })
      out.set(node.id, { note })
    }
  }
  return out
}
