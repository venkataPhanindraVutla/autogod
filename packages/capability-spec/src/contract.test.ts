import { describe, expect, it } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import {
  ERROR_CODES,
  ESCALATION_TRIGGERS,
  GRANT_METHODS,
  GrantSchema,
  RESERVED_ARG_KEYS,
  ToolErrorSchema,
  RUNGS,
  TIERS,
  CapabilitySchema,
  ErrorCodeSchema,
  RungSchema,
  TierSchema,
  ToolResultSchema,
  defineCapability,
} from '@omnis/capability-spec'

const here = import.meta.dirname

describe('T-001 capability-spec contract', () => {
  it('Zod schemas exported', () => {
    expect(TierSchema.parse(0)).toBe(0)
    expect(RungSchema.parse('T0')).toBe('T0')
    expect(ErrorCodeSchema.parse('E_UNSUPPORTED')).toBe('E_UNSUPPORTED')
    expect(ToolResultSchema).toBeTypeOf('object')
    expect(CapabilitySchema).toBeTypeOf('object')
  })

  it('ToolResult carries before, after, dry_run and undo_handle', () => {
    const parsed = ToolResultSchema.parse({
      ok: true,
      dry_run: true,
      before: { brightness: 40 },
      after: { brightness: 70 },
      undo_handle: 'trash:item-1',
    })
    expect(parsed.before).toEqual({ brightness: 40 })
    expect(parsed.after).toEqual({ brightness: 70 })
    expect(parsed.dry_run).toBe(true)
    expect(parsed.undo_handle).toBe('trash:item-1')
  })

  it('T-202 ToolResult needs_human is optional and closed', () => {
    const base = { ok: true, dry_run: false, before: null, after: null, undo_handle: null, undo_unavailable_reason: 'read-only' }
    expect(ToolResultSchema.parse(base).needs_human).toBeUndefined()
    for (const reason of ['otp', 'captcha', 'hardware_key', 'login', 'other']) {
      expect(ToolResultSchema.parse({ ...base, needs_human: { reason, detail: 'wall' } }).needs_human?.reason).toBe(reason)
    }
    expect(ToolResultSchema.safeParse({ ...base, needs_human: { reason: 'sms', detail: 'x' } }).success).toBe(false)
    expect(ToolResultSchema.safeParse({ ...base, needs_human: { reason: 'otp' } }).success).toBe(false)
  })

  it('error codes enumerated', () => {
    expect([...ERROR_CODES]).toEqual(['E_UNSUPPORTED', 'E_DENIED', 'E_TIMEOUT', 'E_PARTIAL'])
    for (const code of ERROR_CODES) {
      expect(ErrorCodeSchema.parse(code)).toBe(code)
    }
    expect(ErrorCodeSchema.safeParse('E_INVENTED').success).toBe(false)
  })

  it('unit tests cover tier and rung enums', () => {
    expect([...TIERS]).toEqual([0, 1, 2, 3])
    expect([...RUNGS]).toEqual(['T0', 'T1', 'T2', 'T3', 'T4', 'T5'])
    for (const tier of TIERS) expect(TierSchema.parse(tier)).toBe(tier)
    for (const rung of RUNGS) expect(RungSchema.parse(rung)).toBe(rung)
    expect(TierSchema.safeParse(4).success).toBe(false)
    expect(TierSchema.safeParse(-1).success).toBe(false)
    expect(RungSchema.safeParse('T6').success).toBe(false)
    expect(RungSchema.safeParse('t0').success).toBe(false)
  })

  it('no imports other than zod', () => {
    const pkg = JSON.parse(readFileSync(path.join(here, '../package.json'), 'utf8')) as {
      dependencies?: Record<string, string>
      devDependencies?: Record<string, string>
    }
    expect(Object.keys(pkg.dependencies ?? {})).toEqual(['zod'])
    expect(pkg.devDependencies ?? {}).toEqual({})

    const sources = readdirSync(here).filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))
    expect(sources.length).toBeGreaterThan(0)
    for (const name of sources) {
      const text = readFileSync(path.join(here, name), 'utf8')
      const specifiers = [...text.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((match) => match[1])
      for (const specifier of specifiers) {
        const allowed =
          specifier === 'zod' ||
          specifier.startsWith('zod/') ||
          specifier.startsWith('./') ||
          specifier.startsWith('../')
        expect(allowed, `${name} imports ${specifier}`).toBe(true)
      }
    }
  })

  it('rejects a failed result that omits the error', () => {
    const parsed = ToolResultSchema.safeParse({
      ok: false,
      dry_run: false,
      before: null,
      after: null,
      undo_handle: null,
      undo_unavailable_reason: 'the OS cannot do this',
    })
    expect(parsed.success).toBe(false)
  })

  it('rejects a null undo handle with no written reason', () => {
    const parsed = ToolResultSchema.safeParse({
      ok: true,
      dry_run: false,
      before: null,
      after: null,
      undo_handle: null,
    })
    expect(parsed.success).toBe(false)
  })

  it('rejects an escalation that does not raise the tier', () => {
    const parsed = CapabilitySchema.safeParse({
      id: 'files.crud.run',
      tier: 2,
      rungs: ['T0'],
      dry_run: true,
      idempotency_key: 'files.crud.run:batch-1',
      tier_escalation: [{ trigger: 'path_outside_root', raise_to: 1 }],
    })
    expect(parsed.success).toBe(false)
  })

  it('rejects a mutation that cannot preview or be retried', () => {
    expect(() =>
      defineCapability({
        id: 'files.crud.run',
        tier: 1,
        rungs: ['T0'],
        args: z.object({ path: z.string() }),
        dry_run: false,
      }),
    ).toThrow()
  })

  it('accepts a mutation whose escalation stays above its base tier', () => {
    const defined = defineCapability({
      id: 'files.crud.run',
      tier: 1,
      rungs: ['T0', 'T2'],
      args: z.object({ path: z.string() }),
      dry_run: true,
      idempotency_key: 'files.crud.run:batch-1',
      tier_escalation: [{ trigger: 'path_outside_root', raise_to: 3 }],
    })
    expect(defined.args.parse({ path: '/tmp/a' })).toEqual({ path: '/tmp/a' })
    expect(ESCALATION_TRIGGERS).toContain('git_force_push')
  })

  it('names every escalation trigger the policy engine knows', () => {
    expect([...ESCALATION_TRIGGERS].sort()).toEqual(
      [
        'docker_prune',
        'external_recipient',
        'git_force_push',
        'glob_delete',
        'media_capture_on',
        'network_access',
        'path_outside_root',
        'payment_or_purchase',
        'prod_cloud_profile',
        'publish_or_post',
        'resend',
      ].sort(),
    )
    const parsed = CapabilitySchema.safeParse({
      id: 'browser.page.click',
      tier: 1,
      rungs: ['T3'],
      dry_run: true,
      idempotency_key: 'browser.page.click',
      tier_escalation: [{ trigger: 'payment_or_purchase', raise_to: 3 }],
    })
    expect(parsed.success).toBe(true)
  })

  it('T-016 untrusted_output on a capability and untrusted on a result are optional and closed', () => {
    const base = { id: 'comms.item.fetch', tier: 0, rungs: ['T0'], dry_run: false, tier_escalation: [] }
    expect(CapabilitySchema.parse(base).untrusted_output).toBeUndefined()
    expect(CapabilitySchema.parse({ ...base, untrusted_output: { source: 'chat' } }).untrusted_output).toEqual({
      source: 'chat',
    })
    expect(CapabilitySchema.safeParse({ ...base, untrusted_output: { source: 'user' } }).success).toBe(false)
    const result = { ok: true, dry_run: false, before: null, after: 'x', undo_handle: null, undo_unavailable_reason: 'read' }
    expect(ToolResultSchema.parse(result).untrusted).toBeUndefined()
    expect(ToolResultSchema.parse({ ...result, untrusted: { source: 'web_page' } }).untrusted).toEqual({
      source: 'web_page',
    })
    expect(ToolResultSchema.safeParse({ ...result, untrusted: { source: 'nope' } }).success).toBe(false)
    expect(
      defineCapability({
        id: 'comms.item.fetch',
        tier: 0,
        rungs: ['T0'],
        args: z.object({}),
        dry_run: false,
        untrusted_output: { source: 'email' },
      }).untrusted_output,
    ).toEqual({ source: 'email' })
  })

  it('accepts only domain.area.verb ids (ADR-0005 amendment 1)', () => {
    const base = { tier: 0, rungs: ['T0'], dry_run: false, tier_escalation: [] }
    for (const id of ['files.convert.image', 'native.audio.set_volume', 'dev.git.commit']) {
      expect(CapabilitySchema.safeParse({ ...base, id }).success, id).toBe(true)
    }
    for (const id of ['files.search', 'echo', 'a.b.c.d', 'Files.search.query', 'files._x.run', 'files.search.', 'files..run', 'dev.git.commit-it']) {
      expect(CapabilitySchema.safeParse({ ...base, id }).success, id).toBe(false)
    }
  })

  it('names media_capture_on and lets a tier 1 capability raise to 2 (ADR-0007)', () => {
    const parsed = CapabilitySchema.safeParse({
      id: 'comms.meeting.toggle',
      tier: 1,
      rungs: ['T4'],
      dry_run: true,
      idempotency_key: 'k',
      tier_escalation: [{ trigger: 'media_capture_on', raise_to: 2 }],
    })
    expect(parsed.success).toBe(true)
  })

  describe('ADR-0011 grant envelope', () => {
    const grant = {
      tier: 2,
      triggers: ['path_outside_root'],
      method: 'click',
      roots: ['/work'],
      org_domains: ['example.com'],
      task_id: 't1',
      node_id: 'n1',
    }

    it('names the grant methods and the reserved argument keys', () => {
      expect([...GRANT_METHODS]).toEqual(['auto', 'notify', 'click', 'key', 'voice'])
      expect([...RESERVED_ARG_KEYS]).toEqual(['grant', 'policy', 'allowed_tier', 'confirmed', 'resend_confirmed', 'roots', 'org_domains', 'bin'])
    })

    it('parses a grant strictly', () => {
      expect(GrantSchema.safeParse(grant).success).toBe(true)
      expect(GrantSchema.safeParse({ ...grant, extra: 1 }).success).toBe(false)
      expect(GrantSchema.safeParse({ ...grant, tier: 4 }).success).toBe(false)
      expect(GrantSchema.safeParse({ ...grant, method: 'telepathy' }).success).toBe(false)
      expect(GrantSchema.safeParse({ ...grant, triggers: ['nope'] }).success).toBe(false)
      expect(GrantSchema.safeParse({ ...grant, task_id: '' }).success).toBe(false)
      expect(GrantSchema.safeParse({ ...grant, node_id: undefined }).success).toBe(false)
    })

    it('carries required_tier and required_triggers on an error and on a dry-run result', () => {
      const error = { code: 'E_DENIED', explanation: 'needs tier 3', required_tier: 3, required_triggers: ['path_outside_root'] }
      expect(ToolErrorSchema.parse(error).required_tier).toBe(3)
      expect(ToolErrorSchema.safeParse({ ...error, required_tier: 5 }).success).toBe(false)
      expect(ToolErrorSchema.safeParse({ code: 'E_DENIED', explanation: 'x' }).success).toBe(true)
      const result = { ok: true, dry_run: true, before: null, after: null, undo_handle: null, undo_unavailable_reason: 'dry run', required_tier: 3, required_triggers: ['glob_delete'] }
      expect(ToolResultSchema.parse(result).required_tier).toBe(3)
      expect(ToolResultSchema.safeParse({ ...result, required_triggers: ['nope'] }).success).toBe(false)
    })

    it('accepts an optional when selector on an escalation, and keeps it', () => {
      const base = { id: 'dev.sys.install', tier: 1, rungs: ['T0'], dry_run: true, idempotency_key: 'k' }
      const parsed = CapabilitySchema.parse({
        ...base,
        tier_escalation: [
          { trigger: 'path_outside_root', raise_to: 3, when: { path_keys: ['cwd'] } },
          { trigger: 'external_recipient', raise_to: 3, when: { equals: { key: 'manager', values: ['apt', 'dnf'] } } },
          { trigger: 'glob_delete', raise_to: 2 },
        ],
      })
      expect(parsed.tier_escalation[0]?.when).toEqual({ path_keys: ['cwd'] })
      expect(parsed.tier_escalation[1]?.when?.equals?.values).toEqual(['apt', 'dnf'])
      expect(parsed.tier_escalation[2]?.when).toBeUndefined()
      const bad = (when: unknown) => CapabilitySchema.safeParse({ ...base, tier_escalation: [{ trigger: 'glob_delete', raise_to: 3, when }] }).success
      expect(bad({ path_keys: [''] })).toBe(false)
      expect(bad({ equals: { key: 'manager', values: [] } })).toBe(false)
      expect(bad({ unknown: true })).toBe(false)
    })

    it('defineCapability keeps the selector', () => {
      const capability = defineCapability({
        id: 'dev.sys.install',
        tier: 1,
        rungs: ['T0'],
        args: z.object({}),
        dry_run: true,
        idempotency_key: 'k',
        tier_escalation: [{ trigger: 'path_outside_root', raise_to: 3, when: { path_keys: ['profile'] } }],
      })
      expect(capability.tier_escalation[0]?.when).toEqual({ path_keys: ['profile'] })
    })
  })
})
