import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { testGrant } from '../../../../shared/src/testing/grant.js'
import { cloudReadTool } from '../../cloud/src/index.js'
import { dockerPruneTool } from './index.js'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function scratch(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'omnis-t025-'))
  dirs.push(dir)
  return dir
}

describe('T-025 docker and cloud read the harness grant', () => {
  it('the published schemas carry no bin, policy or roots, and a call that names one is refused', () => {
    for (const tool of [dockerPruneTool, cloudReadTool]) {
      const schema = JSON.stringify(tool.args.toJSONSchema())
      for (const key of ['"bin"', '"policy"', '"roots"', '"allowed_tier"']) expect(schema, `${tool.id} ${key}`).not.toContain(key)
    }
    const dir = scratch()
    expect(() => dockerPruneTool.args.parse({ target: 'volume', cwd: dir, policy: { allowed_tier: 3, triggers: ['docker_prune'] } })).toThrow()
    expect(() => dockerPruneTool.args.parse({ target: 'volume', cwd: dir, bin: '/bin/rm' })).toThrow()
    expect(() => cloudReadTool.args.parse({ provider: 'aws', service: 's3', operation: 'ls', config_dir: dir, bin: '/bin/rm' })).toThrow()
    expect(dockerPruneTool.args.parse({ target: 'volume', cwd: dir })).toEqual({ target: 'volume', resources: [], cwd: dir })
  })

  it('a prune is tier 3: the dry run reports it, and a voice or tier-2 grant is refused with the tier to ask for', async () => {
    const dir = scratch()
    const args = dockerPruneTool.args.parse({ target: 'volume', cwd: dir })
    const dry = await dockerPruneTool.run(args, { dryRun: true, idempotencyKey: undefined, signal: undefined, grant: testGrant({ tier: 0, method: 'auto', roots: [dir] }) })
    expect(dry).toMatchObject({ ok: true, dry_run: true, required_tier: 3 })
    for (const grant of [testGrant({ tier: 3, method: 'voice', roots: [dir] }), testGrant({ tier: 2, method: 'click', roots: [dir] })]) {
      const live = await dockerPruneTool.run(args, { dryRun: false, idempotencyKey: `prune-${grant.method}-${grant.tier}`, signal: undefined, grant })
      expect(live, grant.method).toMatchObject({ ok: false, error: { code: 'E_DENIED', required_tier: 3 } })
    }
  })
})
