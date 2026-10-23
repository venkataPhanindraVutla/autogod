import { CapabilitySchema } from '@omnis/capability-spec'
import { describe, expect, it } from 'vitest'
import { catalogForSpecialist } from './scope.js'

describe('specialist scope keeps the declared escalation selectors', () => {
  it('copies `when`, so a specialist plan previews the same raise the tool computes (ADR-0011)', () => {
    const capability = CapabilitySchema.parse({
      id: 'dev.env.set',
      tier: 1,
      rungs: ['T0'],
      dry_run: true,
      idempotency_key: 'dev.env.set',
      tier_escalation: [{ trigger: 'path_outside_root', raise_to: 3, when: { path_keys: ['profile'] } }],
    })
    const [kept] = catalogForSpecialist('dev', [{ capability, description: 'set an environment variable' }])
    expect(kept?.capability.tier_escalation[0]?.when).toEqual({ path_keys: ['profile'] })
  })
})
