import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { CapabilitySchema, type Capability } from '@omnis/capability-spec'
import { describe, expect, it } from 'vitest'
import { evaluateGraph } from './engine.js'

function cap(fields: {
  id: string
  tier: 0 | 1 | 2 | 3
  trigger?: Capability['tier_escalation'][number]['trigger']
  raise_to?: 1 | 2 | 3
}): Capability {
  return CapabilitySchema.parse({
    id: fields.id,
    tier: fields.tier,
    rungs: ['T0'],
    dry_run: fields.tier >= 1,
    idempotency_key: fields.tier >= 1 ? `${fields.id}:test` : undefined,
    tier_escalation:
      fields.trigger && fields.raise_to ? [{ trigger: fields.trigger, raise_to: fields.raise_to }] : [],
  })
}

const roots = ['/tmp/work']

describe('T-005 policy engine', () => {
  it('rm with glob escalates', () => {
    const capability = cap({ id: 'test.fixture.remove', tier: 1, trigger: 'glob_delete', raise_to: 3 })
    const escalated = evaluateGraph(
      [{ id: 'rm-glob', capability, args: { command: 'rm', path: '/tmp/work/*' } }],
      { roots },
    )
    expect(escalated.decisions[0]?.tier).toBe(3)
    expect(escalated.decisions[0]?.escalations).toEqual(['glob_delete'])
    const plain = evaluateGraph(
      [{ id: 'rm-one', capability, args: { command: 'rm', path: '/tmp/work/a.txt' } }],
      { roots },
    )
    expect(plain.decisions[0]?.tier).toBe(1)
    expect(plain.confirmations).toEqual([])
  })

  it('a command string raises glob_delete only when it deletes by pattern', () => {
    const capability = cap({ id: 'dev.shell.run', tier: 2, trigger: 'glob_delete', raise_to: 3 })
    const tierOf = (command: string) => evaluateGraph([{ id: 'sh', capability, args: { command, cwd: '/tmp/work' } }], { roots }).decisions[0]?.tier
    for (const command of ['rm -f *.log', 'find . -name "*.tmp" -delete', 'ls *.log | xargs rm', 'rm $(ls build/*)', '/bin/rm a?.txt', 'Remove-Item *.bak']) {
      expect(tierOf(command), command).toBe(3)
    }
    for (const command of ['npm test; echo $?', 'ls *.log', 'printf "%s" "${name:?missing}"', 'rm build/out.txt', 'echo "$*" "$#"']) {
      expect(tierOf(command), command).toBe(2)
    }
  })

  it('git push --force escalates', () => {
    const capability = cap({ id: 'dev.git.push', tier: 2, trigger: 'git_force_push', raise_to: 3 })
    const escalated = evaluateGraph(
      [{ id: 'push-force', capability, args: { command: 'git push --force origin main' } }],
      { roots },
    )
    expect(escalated.decisions[0]?.tier).toBe(3)
    expect(escalated.decisions[0]?.escalations).toEqual(['git_force_push'])
    expect(escalated.confirmations[0]?.targets).toContain('git push --force origin main')
    const plain = evaluateGraph(
      [{ id: 'push', capability, args: { command: 'git push origin main' } }],
      { roots },
    )
    expect(plain.decisions[0]?.tier).toBe(2)
    expect(plain.confirmations).toEqual([])
    expect(plain.notifications.map((item) => item.nodeId)).toEqual(['push'])
  })

  it('out-of-root path escalates', () => {
    const capability = cap({ id: 'files.crud.run', tier: 1, trigger: 'path_outside_root', raise_to: 3 })
    const escalated = evaluateGraph(
      [{ id: 'outside', capability, args: { path: '/etc/passwd' } }],
      { roots },
    )
    expect(escalated.decisions[0]?.tier).toBe(3)
    expect(escalated.confirmations[0]?.targets).toContain('/etc/passwd')
    const inside = evaluateGraph(
      [{ id: 'inside', capability, args: { path: '/tmp/work/notes.txt' } }],
      { roots },
    )
    expect(inside.decisions[0]?.tier).toBe(1)
    const escape = evaluateGraph(
      [{ id: 'escape', capability, args: { path: '../etc/passwd' } }],
      { roots },
    )
    expect(escape.decisions[0]?.tier).toBe(3)
  })

  it('prod cloud profile escalates', () => {
    const capability = cap({ id: 'dev.cloud.exec', tier: 1, trigger: 'prod_cloud_profile', raise_to: 3 })
    const escalated = evaluateGraph([{ id: 'prod', capability, args: { profile: 'prod' } }], { roots })
    expect(escalated.decisions[0]?.tier).toBe(3)
    expect(escalated.decisions[0]?.escalations).toEqual(['prod_cloud_profile'])
    const flagged = evaluateGraph(
      [{ id: 'flag', capability, args: { command: 'aws s3 ls --profile production' } }],
      { roots },
    )
    expect(flagged.decisions[0]?.tier).toBe(3)
    const dev = evaluateGraph([{ id: 'dev', capability, args: { profile: 'dev' } }], { roots })
    expect(dev.decisions[0]?.tier).toBe(1)
  })

  it('whole-graph pass returns the full confirm list', () => {
    const nodes = [
      {
        id: 'rm',
        capability: cap({ id: 'test.fixture.remove', tier: 1, trigger: 'glob_delete', raise_to: 3 }),
        args: { command: 'rm', path: '/tmp/work/*' },
      },
      {
        id: 'push',
        capability: cap({ id: 'dev.git.push', tier: 2, trigger: 'git_force_push', raise_to: 3 }),
        args: { command: 'git push --force origin main' },
      },
      {
        id: 'path',
        capability: cap({ id: 'files.crud.run', tier: 1, trigger: 'path_outside_root', raise_to: 3 }),
        args: { path: '/etc/passwd' },
      },
      {
        id: 'cloud',
        capability: cap({ id: 'dev.cloud.exec', tier: 1, trigger: 'prod_cloud_profile', raise_to: 3 }),
        args: { profile: 'prod-account' },
      },
      {
        id: 'read',
        capability: cap({ id: 'files.search.query', tier: 0 }),
        args: { path: '/tmp/work/notes.txt' },
      },
    ]
    const result = evaluateGraph(nodes, { roots, tier2Mode: 'notify' })
    expect(result.decisions).toHaveLength(5)
    expect(result.confirmations.map((item) => item.nodeId)).toEqual(['rm', 'push', 'path', 'cloud'])
    expect(result.confirmations.every((item) => item.voiceCanApprove === false)).toBe(true)
    expect(result.confirmations.find((item) => item.nodeId === 'path')?.targets).toEqual(['/etc/passwd'])
    expect(result.decisions.find((item) => item.nodeId === 'read')?.tier).toBe(0)
  })

  it('policy has no LLM dependency', () => {
    const dir = import.meta.dirname
    const sources = readdirSync(dir).filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))
    expect(sources.length).toBeGreaterThan(0)
    const banned =
      /openai|@openai|ModelGateway|anthropic|from ['"]@omnis\/harness\/src\/gateway|api\.openai\.com|fetch\(/
    for (const name of sources) {
      const text = readFileSync(path.join(dir, name), 'utf8')
      expect(text, name).not.toMatch(banned)
    }
  })

  it('arguments cannot lower a tier', () => {
    const capability = cap({ id: 'dev.git.push', tier: 2, trigger: 'git_force_push', raise_to: 3 })
    const result = evaluateGraph(
      [
        {
          id: 'force',
          capability,
          args: { command: 'git push --force origin', tier: 0, approve: true },
        },
      ],
      { roots },
    )
    expect(result.decisions[0]?.tier).toBe(3)
    expect(result.decisions[0]?.baseTier).toBe(2)
    expect(result.decisions[0]?.tier).toBeGreaterThanOrEqual(result.decisions[0]?.baseTier ?? 0)
  })

  it('invalid capability throws instead of a partial confirm list', () => {
    const good = {
      id: 'later',
      capability: cap({ id: 'test.fixture.remove', tier: 3 }),
      args: { path: '/tmp/work/a.txt' },
    }
    expect(() =>
      evaluateGraph(
        [{ id: 'bad', capability: { id: 'nope', tier: 9 }, args: {} }, good],
        { roots },
      ),
    ).toThrow(/capability contract/)
  })

  it('external recipient and docker prune escalate, and tier 2 ask mode confirms', () => {
    const mail = cap({ id: 'comms.email.send', tier: 2, trigger: 'external_recipient', raise_to: 3 })
    const sent = evaluateGraph(
      [{ id: 'mail', capability: mail, args: { to: 'ada@other.test' } }],
      { roots, orgDomains: ['example.com'] },
    )
    expect(sent.decisions[0]?.tier).toBe(3)
    expect(sent.confirmations[0]?.voiceCanApprove).toBe(false)
    const internal = evaluateGraph(
      [{ id: 'mail', capability: mail, args: { to: 'ada@example.com' } }],
      { roots, orgDomains: ['example.com'], tier2Mode: 'ask' },
    )
    expect(internal.decisions[0]?.tier).toBe(2)
    expect(internal.confirmations[0]?.voiceCanApprove).toBe(true)

    const prune = cap({ id: 'dev.docker.prune', tier: 1, trigger: 'docker_prune', raise_to: 3 })
    const wiped = evaluateGraph(
      [{ id: 'prune', capability: prune, args: { command: 'docker system prune -af' } }],
      { roots },
    )
    expect(wiped.decisions[0]?.escalations).toEqual(['docker_prune'])
    expect(wiped.confirmations[0]?.targets).toContain('docker system prune -af')
  })
})
