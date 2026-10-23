import { type Tier } from '@omnis/capability-spec'
import { createId } from '@omnis/shared'
import { z } from 'zod'
import { evaluateGraph, PolicyNodeSchema } from '../policy/index.js'
import { TaintError } from './errors.js'
import { fingerprintOf, MIN_FRAGMENT, sharesFragment, type Fingerprint } from './fingerprint.js'
import {
  ConfirmationSchema,
  ProvenanceSchema,
  TagInputSchema,
  type Provenance,
  type Tagged,
  type TaintConfirmation,
  type UntrustedSource,
} from './schema.js'

const NEEDS_CONFIRMATION =
  'a tainted value in a tier 2 or higher argument requires confirmation that names the source'
const VOICE_TIER3 = 'voice cannot approve a tier 3 action'
const MISSING_SOURCE = 'confirmation does not name every tainted source'

export interface TaintSource {
  id: string
  source: UntrustedSource
  label: string
}

/**
 * `allowed` is only the taint gate. An untainted tier-3 node is allowed here
 * and still has to pass the policy engine before it runs.
 */
export interface TaintDecision {
  allowed: boolean
  tainted: boolean
  baseTier: Tier
  tier: Tier
  sources: TaintSource[]
  targets: string[]
  voiceCanApprove: boolean
  error?: {
    code: 'E_DENIED'
    explanation: string
  }
}

export interface TaintTracker {
  tag(input: unknown): Tagged
  derive(parentId: string, text: string): Tagged
  read(id: string): Tagged
  summarize(parentId: string, summary: string): Tagged
  assess(input: unknown): TaintDecision
  /** Every untrusted record this task holds, restored ones included (ADR-0012). */
  sources(): TaintSource[]
  /** Hashes and origin only, never the text. Safe to checkpoint. */
  snapshot(): TaintSnapshot[]
  /** Re-creates records from a checkpoint. A restored record matches by fingerprint only. */
  restore(snapshots: readonly TaintSnapshot[]): void
}

export interface TaintSnapshot {
  id: string
  source: UntrustedSource
  label: string
  grams: string[]
  entities: string[]
  leaves?: string[]
}

export interface TaintTrackerOptions {
  /**
   * Also taint an argument that merely contains a slice of tagged text of at
   * least MIN_FRAGMENT characters, or an email, URL, host or path found in it.
   * The executor turns this on. Off keeps the T-010 rule: whole value only.
   */
  fragments?: boolean
}


interface TaintRecord {
  id: string
  source: UntrustedSource
  label: string
  text: string
  print: Fingerprint | undefined
}

interface Hit {
  record: TaintRecord
  targets: Set<string>
}

const AssessEnvelope = z.object({
  node: z.unknown(),
  context: z.unknown().optional(),
  provenance: z.array(ProvenanceSchema).optional(),
  confirmation: z.unknown().optional(),
})

function walkStrings(value: unknown, out: string[], numbers = false): void {
  if (typeof value === 'string') {
    out.push(value)
    return
  }
  // An amount can be a number. Only fragment matching looks at it.
  if (numbers && typeof value === 'number' && Number.isFinite(value)) {
    out.push(String(value))
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) walkStrings(item, out, numbers)
    return
  }
  if (value !== null && typeof value === 'object') {
    for (const inner of Object.values(value)) walkStrings(inner, out, numbers)
  }
}

function stringsAt(args: Record<string, unknown>, key: string): string[] {
  if (!Object.hasOwn(args, key)) {
    throw new TaintError('provenance path is not a string argument')
  }
  const value = args[key]
  if (typeof value === 'string') return [value]
  if (Array.isArray(value) && value.every((item) => typeof item === 'string')) return value
  throw new TaintError('provenance path is not a string argument')
}

function consider(hits: Map<string, Hit>, record: TaintRecord, targets: readonly string[]): void {
  let hit = hits.get(record.id)
  if (!hit) {
    hit = { record, targets: new Set() }
    hits.set(record.id, hit)
  }
  for (const target of targets) hit.targets.add(target)
}

function toTagged(record: TaintRecord): Tagged {
  return {
    id: record.id,
    source: record.source,
    label: record.label,
    text: record.text,
    tainted: true,
  }
}

export function createTaintTracker(options: TaintTrackerOptions = {}): TaintTracker {
  const fragments = options.fragments === true
  const records = new Map<string, TaintRecord>()

  function mustGet(id: string): TaintRecord {
    const found = records.get(id)
    if (!found) throw new TaintError('unknown taint id')
    return found
  }

  function put(source: UntrustedSource, label: string, text: string): Tagged {
    const id = createId('taint')
    const record: TaintRecord = { id, source, label, text, print: fragments ? fingerprintOf(text) : undefined }
    records.set(id, record)
    return toTagged(record)
  }

  function deriveFrom(parentId: string, text: string): Tagged {
    if (typeof parentId !== 'string' || parentId.length === 0 || typeof text !== 'string' || text.length === 0) {
      throw new TaintError('derive requires a taint id and a non-empty excerpt')
    }
    const parent = mustGet(parentId)
    return put(parent.source, parent.label, text)
  }

  function involved(args: Record<string, unknown>, provenance: readonly Provenance[]): Map<string, Hit> {
    const hits = new Map<string, Hit>()
    for (const item of provenance) {
      consider(hits, mustGet(item.taintId), stringsAt(args, item.path))
    }
    const strings: string[] = []
    walkStrings(args, strings, fragments)
    for (const value of strings) {
      for (const record of records.values()) {
        // The whole tagged value has to appear. A shorter slice is tainted
        // only when derive() recorded it, so a page does not taint every word.
        if (record.text.length > 0 && (!fragments || record.text.length >= MIN_FRAGMENT) && value.includes(record.text)) {
          consider(hits, record, [value])
        } else if (record.print && sharesFragment(record.print, value)) {
          consider(hits, record, [value])
        }
      }
    }
    return hits
  }

  return {
    tag(input: unknown): Tagged {
      const parsed = TagInputSchema.safeParse(input)
      if (!parsed.success) throw new TaintError('a taint tag does not match the schema')
      return put(parsed.data.source, parsed.data.label, parsed.data.text)
    },

    derive(parentId: string, text: string): Tagged {
      return deriveFrom(parentId, text)
    },

    read(id: string): Tagged {
      if (typeof id !== 'string' || id.length === 0) throw new TaintError('unknown taint id')
      return toTagged(mustGet(id))
    },

    summarize(parentId: string, summary: string): Tagged {
      // The caller already summarized. This record only keeps the taint.
      return deriveFrom(parentId, summary)
    },

    sources(): TaintSource[] {
      return [...records.values()].map((record) => ({ id: record.id, source: record.source, label: record.label }))
    },

    snapshot(): TaintSnapshot[] {
      return [...records.values()].flatMap((record) =>
        record.print
          ? [
              {
                id: record.id,
                source: record.source,
                label: record.label,
                grams: [...record.print.grams],
                entities: [...record.print.entities],
                leaves: [...record.print.leaves],
              },
            ]
          : [],
      )
    },

    restore(snapshots: readonly TaintSnapshot[]): void {
      for (const item of snapshots) {
        if (records.has(item.id)) continue
        records.set(item.id, {
          id: item.id,
          source: item.source,
          label: item.label,
          text: '',
          print: { grams: new Set(item.grams), entities: new Set(item.entities), leaves: new Set(item.leaves ?? []) },
        })
      }
    },

    assess(input: unknown): TaintDecision {
      const envelope = AssessEnvelope.safeParse(input)
      if (!envelope.success) throw new TaintError('a taint assessment does not match the schema')
      let confirmation: TaintConfirmation | undefined
      if (envelope.data.confirmation !== undefined) {
        const parsed = ConfirmationSchema.safeParse(envelope.data.confirmation)
        if (!parsed.success) throw new TaintError('a taint confirmation does not match the schema')
        for (const id of parsed.data.taintIds) mustGet(id)
        confirmation = parsed.data
      }
      // Effective tier, after escalation. The number from policy is never lowered.
      const pass = evaluateGraph([envelope.data.node], envelope.data.context ?? {})
      const policy = pass.decisions[0]
      if (!policy) throw new TaintError('policy returned no decision')
      const parsedNode = PolicyNodeSchema.safeParse(envelope.data.node)
      if (!parsedNode.success) throw new TaintError('a graph node does not match the capability contract')
      const hits = involved(parsedNode.data.args, envelope.data.provenance ?? [])
      const sources: TaintSource[] = [...hits.values()].map((hit) => ({
        id: hit.record.id,
        source: hit.record.source,
        label: hit.record.label,
      }))
      const targets = [...new Set([...hits.values()].flatMap((hit) => [...hit.targets]))]
      const tainted = hits.size > 0
      const needsConfirmation = tainted && policy.tier >= 2
      const base = {
        tainted,
        baseTier: policy.baseTier,
        tier: policy.tier,
        sources,
        targets,
      }
      if (!needsConfirmation) {
        return { allowed: true, voiceCanApprove: false, ...base }
      }
      const covered = new Set(confirmation?.taintIds ?? [])
      const namesEverySource = sources.every((source) => covered.has(source.id))
      if (confirmation && namesEverySource && confirmation.approver === 'voice' && policy.tier >= 3) {
        return {
          allowed: false,
          voiceCanApprove: false,
          ...base,
          error: { code: 'E_DENIED', explanation: VOICE_TIER3 },
        }
      }
      if (confirmation && namesEverySource) {
        return { allowed: true, voiceCanApprove: false, ...base }
      }
      return {
        allowed: false,
        voiceCanApprove: policy.tier < 3,
        ...base,
        error: {
          code: 'E_DENIED',
          explanation: confirmation ? MISSING_SOURCE : NEEDS_CONFIRMATION,
        },
      }
    },
  }
}
