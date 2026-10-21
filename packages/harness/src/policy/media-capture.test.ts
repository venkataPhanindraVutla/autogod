import { CapabilitySchema } from '@omnis/capability-spec'
import { describe, expect, it } from 'vitest'
import { evaluateGraph } from './engine.js'

const toggle = CapabilitySchema.parse({
  id: 'comms.meeting.toggle',
  tier: 1,
  rungs: ['T4'],
  dry_run: true,
  idempotency_key: 'comms.meeting.toggle:caller-key',
  tier_escalation: [{ trigger: 'media_capture_on', raise_to: 2 }],
})

function tierOf(args: Record<string, unknown>): number {
  return evaluateGraph([{ id: 'n', capability: toggle, args }])['decisions'][0]!.tier
}

describe('ADR-0007 media_capture_on', () => {
  it('turning a mic or camera on is tier 2; turning it off stays tier 1', () => {
    expect(tierOf({ provider: 'zoom', device: 'camera', state: 'on' })).toBe(2)
    expect(tierOf({ provider: 'zoom', device: 'mic', state: 'on' })).toBe(2)
    expect(tierOf({ provider: 'zoom', device: 'camera', state: 'off' })).toBe(1)
    expect(tierOf({ provider: 'zoom', device: 'mic', state: 'off' })).toBe(1)
  })
})
