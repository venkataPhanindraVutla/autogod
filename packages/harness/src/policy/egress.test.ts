import { CapabilitySchema } from '@omnis/capability-spec'
import { describe, expect, it } from 'vitest'
import { evaluateGraph, isOutbound } from './index.js'

describe('ADR-0012 outbound capabilities and network_access', () => {
  it('lists sends, posts, uploads, form fills and typed text as outbound', () => {
    for (const id of ['comms.message.send', 'dev.http.request', 'dev.git.push', 'browser.page.fill', 'browser.page.upload', 'gui.vision.type']) {
      expect(isOutbound(id, {})).toBe(true)
    }
  })

  it('keeps local work, drafts and navigation out of the list', () => {
    for (const id of ['files.crud.run', 'comms.message.draft', 'util.clipboard.run', 'browser.page.navigate', 'docs.docx.edit']) {
      expect(isOutbound(id, {})).toBe(false)
    }
  })

  it('treats a capability outside the first-party domains as outbound', () => {
    expect(isOutbound('weather.city.forecast', {})).toBe(true)
  })

  it('a shell call is outbound only with network: true', () => {
    expect(isOutbound('dev.shell.run', { command: 'ls' })).toBe(false)
    expect(isOutbound('dev.shell.run', { command: 'ls', network: 'yes' })).toBe(false)
    expect(isOutbound('dev.shell.run', { command: 'ls', network: true })).toBe(true)
  })

  it('network: true raises a capability that declares network_access', () => {
    const capability = CapabilitySchema.parse({
      id: 'dev.shell.run',
      tier: 2,
      rungs: ['T0'],
      dry_run: true,
      idempotency_key: 'dev.shell.run',
      tier_escalation: [{ trigger: 'network_access', raise_to: 3 }],
    })
    const pass = evaluateGraph(
      [
        { id: 'off', capability, args: { command: 'ls', cwd: '/tmp/work' } },
        { id: 'on', capability, args: { command: 'ls', cwd: '/tmp/work', network: true } },
      ],
      { roots: ['/tmp/work'] },
    )
    expect(pass.decisions.map((decision) => [decision.nodeId, decision.tier])).toEqual([
      ['off', 2],
      ['on', 3],
    ])
    expect(pass.decisions[1]?.escalations).toContain('network_access')
  })
})
