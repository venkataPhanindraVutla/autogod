/**
 * Repo-level guard for ADR-0005 amendment 1. The schema rejects a bad id when a
 * capability is built, but ids declared through other helpers or constants are
 * only caught by reading the source. Text scan only: no tool package is imported.
 */
import { describe, expect, it } from 'vitest'
import { loadToolSource } from './test-support/tool-source.js'

const ID_PATTERN = /^[a-z][a-z0-9]*\.[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/

/** `id: 'x.y'` next to a `tier:` (a definition), or the first argument of a definition helper. */
const ID_FIELD = /\bid:\s*(['"`])([^'"`\n]+)\1([\s\S]{0,700})/g
const HELPER_CALL = /\b(?:meta|tool|cap|capability|defineCapability|defineTool|editSpec)\(\s*(['"`])([^'"`\n]+)\1/g

export function findBadCapabilityIds(sources: ReadonlyMap<string, string>): string[] {
  const bad: string[] = []
  for (const [file, text] of sources) {
    const candidates: string[] = []
    for (const m of text.matchAll(ID_FIELD)) {
      if (/\btier:/.test(m[3] ?? '') && m[2]!.includes('.')) candidates.push(m[2]!)
    }
    for (const m of text.matchAll(HELPER_CALL)) {
      if (m[2]!.includes('.')) candidates.push(m[2]!)
    }
    for (const id of new Set(candidates)) {
      if (!ID_PATTERN.test(id)) bad.push(`${file}: ${id}`)
    }
  }
  return bad
}

describe('T-018 capability id conformance scan', () => {
  it('finds at least the known capability definitions', () => {
    const ids = new Set<string>()
    for (const text of loadToolSource().values()) {
      for (const m of text.matchAll(/['"](browser\.page\.navigate|comms\.message\.send|files\.search\.query)['"]/g)) ids.add(m[1]!)
    }
    expect(ids.size).toBe(3)
  })

  it('every tool package declares domain.area.verb ids', () => {
    expect(findBadCapabilityIds(loadToolSource())).toEqual([])
  })

  it('fails on a planted bad id (two segments, helper call and id field)', () => {
    const planted = new Map([
      ['planted/a.ts', "export const x = meta('files.search', 0, false)"],
      ['planted/b.ts', "export const y = { id: 'util.timer', tier: 1, rungs: ['T0'] }"],
      ['planted/c.ts', "export const z = { id: 'util.timer.run', tier: 1 }"],
    ])
    const bad = findBadCapabilityIds(planted)
    expect(bad).toEqual(['planted/a.ts: files.search', 'planted/b.ts: util.timer'])
  })
})
