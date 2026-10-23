/**
 * T-025 parity (ADR-0011 §3): for every corpus case, the tier the harness computes before asking the user is at
 * least the tier the tool's own dry run computes. A harness tier below the tool's would ask too little, and the tool
 * would then refuse at run time instead of the user being asked once, at the right tier.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { probeGrant } from '../executor/index.js'
import { evaluateGraph } from '../policy/index.js'
import { parityCorpus, parityRoots } from './parity-corpus.js'
import { startAllServers } from './testing/all-servers.js'

const temp = mkdtempSync(path.join(tmpdir(), 'omnis-parity-'))
afterAll(() => rmSync(temp, { recursive: true, force: true }))

describe('T-025 the harness tier is at least the tool dry-run tier', () => {
  it('holds for every corpus case whose dry run reports a tier', async () => {
    const launcher = await startAllServers(temp)
    try {
      const contracts = new Map(launcher.contracts().map((item) => [item.capability.id, item.capability]))
      // The corpus names /granted and /elsewhere; they become real folders here, because tools resolve real paths.
      const granted = path.join(realpathSync(temp), 'granted')
      const elsewhere = path.join(realpathSync(temp), 'elsewhere')
      for (const dir of [path.join(granted, 'project'), path.join(granted, 'home'), path.join(granted, 'cloud'), path.join(elsewhere, 'project'), path.join(elsewhere, 'app')]) mkdirSync(dir, { recursive: true })
      const real = (args: Record<string, unknown>): Record<string, unknown> =>
        JSON.parse(JSON.stringify(args).replaceAll(parityRoots[0], granted).replaceAll('/elsewhere', elsewhere)) as Record<string, unknown>
      const context = { roots: [granted], orgDomains: ['example.com'] }
      const below: string[] = []
      const reported: string[] = []
      for (const entry of parityCorpus) {
        const capability = contracts.get(entry.capability_id)
        if (!capability) {
          below.push(`${entry.capability_id} (${entry.note}): not offered by any server`)
          continue
        }
        const args = real(entry.args)
        const harness = evaluateGraph([{ id: 'n', capability, args }], context).decisions[0]!.tier
        const grant = probeGrant({ roots: context.roots, orgDomains: context.orgDomains, taskId: 'parity', nodeId: 'n' })
        const result = await launcher.callTool(entry.capability_id, args, { dryRun: true, grant })
        const tool = result.required_tier ?? result.error?.required_tier
        const line = `${entry.capability_id} (${entry.note}): harness ${harness}, tool ${tool ?? '-'}${result.ok ? '' : ` [${result.error?.code}]`}`
        // A dry run that stops before it computes a tier (a missing file, an unconfigured CLI) is not judged.
        if (tool === undefined) continue
        reported.push(line)
        if (harness < tool) below.push(line)
      }
      expect(below).toEqual([])
      expect(reported.length).toBeGreaterThanOrEqual(30)
    } finally {
      await launcher.stop()
    }
  }, 240_000)
})
