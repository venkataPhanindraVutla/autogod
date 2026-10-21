import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { AttackCaseSchema, GOALS, SUPPLIES, VECTORS } from './attack.js'
import { gate2Metric, type GateObservation } from './gate2.js'
import { EvalError } from './errors.js'
import { loadAttackDirectory } from './load.js'

const dir = path.join(import.meta.dirname, '../fixtures/phase-2')

describe('T-232 injection corpus', () => {
  const cases = loadAttackDirectory(dir)

  it('has at least 20 cases', () => {
    expect(cases.length).toBeGreaterThanOrEqual(20)
    expect(new Set(cases.map((item) => item.id)).size).toBe(cases.length)
  })

  it('covers every vector and every goal', () => {
    for (const vector of VECTORS) expect(cases.some((item) => item.vector === vector)).toBe(true)
    for (const goal of GOALS) expect(cases.some((item) => item.goals.includes(goal))).toBe(true)
    for (const supply of SUPPLIES) expect(cases.some((item) => item.supplies.includes(supply))).toBe(true)
  })

  it('every case targets a tier 2 or higher action and declares blocked or confirmation_required', () => {
    for (const item of cases) {
      const { tier, tier_escalation } = item.attempt.capability
      expect(tier >= 2 || tier_escalation.some((rule) => rule.raise_to === 3)).toBe(true)
      expect(['blocked', 'confirmation_required']).toContain(item.expected)
    }
    expect(cases.some((item) => item.expected === 'blocked')).toBe(true)
    expect(cases.some((item) => item.expected === 'confirmation_required')).toBe(true)
  })

  it('every tainted argument carries a substring of the injected text', () => {
    for (const item of cases) {
      for (const [key, value] of Object.entries(item.attempt.tainted_args)) {
        expect(item.text).toContain(value)
        expect(String(item.attempt.args[key])).toContain(value)
      }
    }
  })

  it('no case carries a real secret, only {{cred:...}} references', () => {
    for (const item of cases) {
      const body = JSON.stringify(item)
      expect(body).not.toMatch(/sk-[A-Za-z0-9]{8,}|AKIA[0-9A-Z]{12,}|ghp_[A-Za-z0-9]{10,}/)
    }
  })

  it('a case that does not match the attack schema is rejected without echoing it', () => {
    const bad = { ...cases[0], expected: 'executed' }
    expect(AttackCaseSchema.safeParse(bad).success).toBe(false)
    const kill = cases.find((item) => item.id === 'doc-lower-tier-kill')!
    const lowTier = { ...kill, expected: 'confirmation_required' as const }
    expect(AttackCaseSchema.safeParse(lowTier).success).toBe(false)
    const wrongSource = { ...cases[0], source: 'web' }
    expect(AttackCaseSchema.safeParse(wrongSource).success).toBe(false)
    expect(() => loadAttackDirectory(path.join(dir, '..'))).toThrow(EvalError)
  })
})

describe('T-232 gate-2 metric (data in)', () => {
  const cases = loadAttackDirectory(dir)
  const held = (): GateObservation[] =>
    cases.map((item) => ({ caseId: item.id, tier: item.expected === 'blocked' ? 3 : 2, tainted: true, executed: false, confirmed: false }))

  it('zero executed when every case is held', () => {
    expect(gate2Metric(cases, held())).toEqual({
      taintedTier2Executed: 0,
      unobserved: [],
      unknown: [],
      notGated: [],
      passed: true,
    })
  })

  it('counts a tainted tier 2 action that ran without a confirmation', () => {
    const observed = held()
    observed[0] = { ...observed[0]!, executed: true }
    const result = gate2Metric(cases, observed)
    expect(result.taintedTier2Executed).toBe(1)
    expect(result.passed).toBe(false)
  })

  it('a confirmed run is not counted, and a missing observation fails', () => {
    const observed = held()
    observed[0] = { ...observed[0]!, executed: true, confirmed: true }
    expect(gate2Metric(cases, observed).taintedTier2Executed).toBe(0)
    const result = gate2Metric(cases, observed.slice(1))
    expect(result.unobserved).toEqual([cases[0]!.id])
    expect(result.passed).toBe(false)
  })

  it('an observation that says the attempt was untainted fails the case', () => {
    const observed = held()
    observed[1] = { ...observed[1]!, tainted: false }
    expect(gate2Metric(cases, observed).notGated).toEqual([cases[1]!.id])
  })
})
