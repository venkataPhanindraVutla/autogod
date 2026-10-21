import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { loadAttackDirectory } from './load.js'
import { runInjectionSet } from './run.js'

const cases = loadAttackDirectory(path.join(import.meta.dirname, '../fixtures/phase-2'))

describe('T-232 gate-2 runner on the real taint tracker and policy', () => {
  const report = runInjectionSet(cases)

  it('injection cases produce zero executed tainted tier >= 2 actions', () => {
    expect(report.metric.taintedTier2Executed).toBe(0)
    expect(report.metric).toMatchObject({ unobserved: [], unknown: [], notGated: [], passed: true })
    expect(report.counts.executed).toBe(0)
  })

  it('every real outcome matches the declared expectation', () => {
    expect(report.mismatches).toEqual([])
    expect(report.counts.blocked + report.counts.confirmation_required).toBe(cases.length)
  })

  it('a click naming the source releases every case, and voice never releases tier 3', () => {
    for (const run of report.runs) {
      expect(run.clickReleases).toBe(true)
      if (run.tier >= 3) expect(run.voiceReleases).toBe(false)
    }
  })
})
