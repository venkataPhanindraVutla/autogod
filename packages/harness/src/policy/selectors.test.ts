import { CapabilitySchema, type Capability } from '@omnis/capability-spec'
import { describe, expect, it } from 'vitest'
import { evaluateGraph } from './engine.js'

const roots = ['/tmp/work']

function cap(escalation: Capability['tier_escalation'], tier: 0 | 1 | 2 = 1): Capability {
  return CapabilitySchema.parse({
    id: 'dev.sys.install',
    tier,
    rungs: ['T0'],
    dry_run: true,
    idempotency_key: 'dev.sys.install:declared',
    tier_escalation: escalation,
  })
}

function tierOf(capability: Capability, args: Record<string, unknown>): { tier: number; escalations: string[] } {
  const decision = evaluateGraph([{ id: 'n', capability, args }], { roots }).decisions[0]!
  return { tier: decision.tier, escalations: decision.escalations }
}

describe('T-024 policy selectors (`when`, ADR-0011)', () => {
  const byPath = cap([{ trigger: 'path_outside_root', raise_to: 3, when: { path_keys: ['cwd', 'profile', 'journal_dir'] } }])
  const withoutSelector = cap([{ trigger: 'path_outside_root', raise_to: 3 }])

  it('path_keys checks the declared keys against the roots, which the fixed key list does not', () => {
    // profile is not among the fixed path keys: without the selector the harness stays at the base tier.
    expect(tierOf(withoutSelector, { profile: '/home/u/.zshrc' })).toEqual({ tier: 1, escalations: [] })
    // cwd joined the fixed keys in the 2026-10-23 review.
    expect(tierOf(withoutSelector, { cwd: '/etc' }).tier).toBe(3)
    expect(tierOf(byPath, { cwd: '/etc' })).toEqual({ tier: 3, escalations: ['path_outside_root'] })
    expect(tierOf(byPath, { profile: '/home/u/.zshrc' }).tier).toBe(3)
    expect(tierOf(byPath, { journal_dir: '/var/log' }).tier).toBe(3)
  })

  it('path_keys leaves a path inside the roots alone, and the fixed keys still apply', () => {
    expect(tierOf(byPath, { cwd: '/tmp/work/project', profile: '/tmp/work/.zshrc' }).tier).toBe(1)
    expect(tierOf(byPath, { path: '/etc/hosts' }).tier).toBe(3)
  })

  it('path_keys matches the key name case-insensitively, as the fixed keys do, and reads arrays', () => {
    expect(tierOf(byPath, { CWD: '/etc' }).tier).toBe(3)
    const many = cap([{ trigger: 'path_outside_root', raise_to: 3, when: { path_keys: ['dirs'] } }])
    expect(tierOf(many, { dirs: ['/tmp/work/a', '/etc'] }).tier).toBe(3)
  })

  it('the fixed keys cover attachments, outputs and nested paths (review 2026-10-23)', () => {
    expect(tierOf(withoutSelector, { attachments: ['/tmp/work/a.pdf', '/etc/passwd'] }).tier).toBe(3)
    expect(tierOf(withoutSelector, { output_path: '/Users/x/Desktop/out.docx' }).tier).toBe(3)
    expect(tierOf(withoutSelector, { blocks: [{ type: 'image', image_path: '/etc/shadow.png' }] }).tier).toBe(3)
    expect(tierOf(withoutSelector, { blocks: [{ type: 'image', image_path: '/tmp/work/ok.png' }] }).tier).toBe(1)
  })

  it('an empty roots list is outside for every declared key', () => {
    const decision = evaluateGraph([{ id: 'n', capability: byPath, args: { cwd: '/tmp/work' } }], { roots: [] }).decisions[0]!
    expect(decision.tier).toBe(3)
  })

  it('equals raises on an exact argument value and names the rule trigger', () => {
    const manager = cap([{ trigger: 'external_recipient', raise_to: 3, when: { equals: { key: 'manager', values: ['apt', 'dnf', 'script'] } } }])
    for (const value of ['apt', 'dnf', 'script']) expect(tierOf(manager, { manager: value })).toEqual({ tier: 3, escalations: ['external_recipient'] })
    expect(tierOf(manager, { manager: 'homebrew' }).tier).toBe(1)
    expect(tierOf(manager, { manager: 'APT' }).tier).toBe(1)
    expect(tierOf(manager, {}).tier).toBe(1)
    expect(tierOf(manager, { manager: ['apt'] }).tier).toBe(3)
  })

  it('equals on a machine scope raises, a user scope does not', () => {
    const scope = cap([{ trigger: 'path_outside_root', raise_to: 3, when: { equals: { key: 'scope', values: ['machine'] } } }], 2)
    expect(tierOf(scope, { scope: 'machine' }).tier).toBe(3)
    expect(tierOf(scope, { scope: 'user' }).tier).toBe(2)
  })

  it('a selector only adds to the trigger matcher: it never lowers a tier the fixed matcher raised', () => {
    const rule = cap([{ trigger: 'glob_delete', raise_to: 3, when: { equals: { key: 'manager', values: ['apt'] } } }])
    expect(tierOf(rule, { path: '/tmp/work/*', manager: 'homebrew' }).tier).toBe(3)
  })
})
