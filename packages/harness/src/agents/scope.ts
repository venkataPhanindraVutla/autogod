/**
 * A specialist's tool list is the retriever's turn list, or an injected list
 * of the same shape. A capability from another domain is a hard failure.
 * Dropping it would hide a retrieval miss (AGENTS.md: no silent fallback).
 * Catalog descriptions stay out of the view: they are retrieval text, not a
 * result the caller should log.
 */
import { CapabilitySchema, type Capability } from '@omnis/capability-spec'
import { z } from 'zod'
import { CORE_TOOL_IDS, CORE_TOOLS, SEARCH_TOOLS, type SearchToolsMeta } from '../retriever/core.js'
import type { RetrievedCapability, TurnRetrieval } from '../retriever/retriever.js'
import { AgentError } from './errors.js'
import { SPECIALIST_LIST, type SpecialistId, SpecialistIdSchema, specialistOwns } from './specialists.js'

export interface SpecialistCoreTool {
  kind: 'core'
  id: (typeof CORE_TOOL_IDS)[number]
  description: string
}

export interface SpecialistCapabilityTool {
  kind: 'capability'
  id: string
  capability: Capability
}

export type SpecialistTool = SpecialistCoreTool | SpecialistCapabilityTool

export interface SpecialistView {
  specialist: SpecialistId
  tools: SpecialistTool[]
  searchTools: SearchToolsMeta
  /** Prompt hints for the specialist. Never read by policy or taint. Absent when empty. */
  instructions?: string
}

export interface ScopedTools {
  view: SpecialistView
  capabilities: Capability[]
}

const CatalogEntrySchema = z.object({
  capability: CapabilitySchema,
  description: z.string().trim().min(1),
})

function copyCapability(capability: Capability): Capability {
  const copy = {
    id: capability.id,
    tier: capability.tier,
    rungs: [...capability.rungs],
    dry_run: capability.dry_run,
    ...(capability.idempotency_key !== undefined ? { idempotency_key: capability.idempotency_key } : {}),
    tier_escalation: capability.tier_escalation.map((rule) => ({
      trigger: rule.trigger,
      raise_to: rule.raise_to,
      // Dropping the selector would let a specialist's plan preview compute a lower tier than the tool does (ADR-0011).
      ...(rule.when !== undefined ? { when: structuredClone(rule.when) } : {}),
    })),
    // Dropping this would let a planned graph skip tainting the tool's output (AGENTS.md rule 4).
    ...(capability.untrusted_output !== undefined ? { untrusted_output: { ...capability.untrusted_output } } : {}),
  }
  const parsed = CapabilitySchema.safeParse(copy)
  if (!parsed.success) {
    throw new AgentError('E_UNSUPPORTED', 'a catalog entry does not match the capability contract')
  }
  return parsed.data
}

function outside(id: string): AgentError {
  // Echo a capability id only. Anything else might be a query or a file body.
  return /^[a-z][a-z0-9]*(\.[a-z][a-z0-9_]*)+$/.test(id)
    ? new AgentError('E_UNSUPPORTED', `capability ${id} is outside this specialist`)
    : new AgentError('E_UNSUPPORTED', 'a surfaced tool is outside this specialist')
}

export function assertOwned(specialist: SpecialistId, capabilityId: string): void {
  if (!specialistOwns(specialist, capabilityId)) throw outside(capabilityId)
}

function coreTool(id: string): SpecialistCoreTool {
  const found = CORE_TOOLS.find((tool) => tool.id === id)
  if (!found) throw new AgentError('E_UNSUPPORTED', 'a surfaced tool does not match the retriever shape')
  return { kind: 'core', id: found.id, description: found.description }
}

function capabilityTool(specialist: SpecialistId, raw: unknown): { tool: SpecialistCapabilityTool; capability: Capability } {
  const record = z
    .object({
      id: z.string(),
      capability: CapabilitySchema,
    })
    .safeParse(raw)
  if (!record.success) {
    throw new AgentError('E_UNSUPPORTED', 'a surfaced tool does not match the retriever shape')
  }
  if (record.data.id !== record.data.capability.id) {
    throw new AgentError('E_UNSUPPORTED', 'a surfaced tool does not match its capability')
  }
  if (!specialistOwns(specialist, record.data.capability.id)) throw outside(record.data.capability.id)
  const capability = copyCapability(record.data.capability)
  return {
    capability,
    tool: { kind: 'capability', id: capability.id, capability },
  }
}

function pushTool(specialist: SpecialistId, raw: unknown, scoped: ScopedTools): void {
  const kind = z.object({ kind: z.enum(['core', 'capability']) }).safeParse(raw)
  if (!kind.success) throw new AgentError('E_UNSUPPORTED', 'a surfaced tool does not match the retriever shape')
  if (kind.data.kind === 'core') {
    const id = z.object({ id: z.enum(CORE_TOOL_IDS) }).safeParse(raw)
    if (!id.success) throw new AgentError('E_UNSUPPORTED', 'a surfaced tool does not match the retriever shape')
    scoped.view.tools.push(coreTool(id.data.id))
    return
  }
  const owned = capabilityTool(specialist, raw)
  scoped.view.tools.push(owned.tool)
  scoped.capabilities.push(owned.capability)
}

function blank(specialist: SpecialistId): ScopedTools {
  return {
    view: {
      specialist,
      tools: [],
      searchTools: { name: SEARCH_TOOLS.name, description: SEARCH_TOOLS.description },
    },
    capabilities: [],
  }
}

export function catalogForSpecialist(
  specialist: unknown,
  entries: unknown,
): Array<{ capability: Capability; description: string }> {
  const id = SpecialistIdSchema.safeParse(specialist)
  if (!id.success) throw new AgentError('E_UNSUPPORTED', `specialist is not one of ${SPECIALIST_LIST}`)
  if (!Array.isArray(entries)) throw new AgentError('E_UNSUPPORTED', 'the catalog batch is not a list')
  const kept: Array<{ capability: Capability; description: string }> = []
  const seen = new Set<string>()
  for (const raw of entries) {
    const parsed = CatalogEntrySchema.safeParse(raw)
    if (!parsed.success) {
      throw new AgentError('E_UNSUPPORTED', 'a catalog entry does not match the capability contract')
    }
    if (!specialistOwns(id.data, parsed.data.capability.id)) continue
    if (seen.has(parsed.data.capability.id)) {
      throw new AgentError('E_UNSUPPORTED', `duplicate capability id ${parsed.data.capability.id}`)
    }
    seen.add(parsed.data.capability.id)
    kept.push({
      capability: copyCapability(parsed.data.capability),
      description: parsed.data.description,
    })
  }
  return kept
}

export function scopeRetrieval(specialist: SpecialistId, retrieval: TurnRetrieval): ScopedTools {
  if (retrieval.searchTools.name !== SEARCH_TOOLS.name) {
    throw new AgentError('E_UNSUPPORTED', 'a surfaced tool does not match the retriever shape')
  }
  const scoped = blank(specialist)
  for (const tool of retrieval.tools) pushTool(specialist, tool, scoped)
  return scoped
}

export function scopeSearch(specialist: SpecialistId, hits: readonly RetrievedCapability[]): ScopedTools {
  const scoped = blank(specialist)
  for (const hit of hits) pushTool(specialist, hit, scoped)
  return scoped
}

export function scopeInjected(specialist: SpecialistId, tools: unknown): ScopedTools {
  if (!Array.isArray(tools)) throw new AgentError('E_UNSUPPORTED', 'the catalog batch is not a list')
  const scoped = blank(specialist)
  for (const tool of tools) pushTool(specialist, tool, scoped)
  return scoped
}
