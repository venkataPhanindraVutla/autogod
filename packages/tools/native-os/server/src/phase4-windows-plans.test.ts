import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { windowsGradeANodes } from '../../../../evals/golden-tasks/src/test-support/phase4-platforms.js'
import { closeLiveHelperSession } from './helper-session.js'
import { createNativeOsRegistry } from './registry.js'

/**
 * T-406: the Windows plans of the native and utility golden tasks, called on the real tools in dry-run with no helper.
 * The native-os tools publish a partial JSON schema (their own parsers are richer), so the contract check in
 * `packages/harness/src/launcher/phase4-windows-alignment.test.ts` leaves these nodes to this file. A dry run
 * parses the arguments first and only then asks the helper, which is not configured here, so an argument the tool
 * does not take answers "do not match the schema" and an argument it takes answers "the helper is not configured".
 * Nothing touches the OS, and Windows is not run: the plans stay "pending live Windows run".
 */
const SCHEMA = /do not match the schema|arguments do not match/i

beforeEach(() => {
  delete process.env.OMNIS_NATIVE_HELPER
  delete process.env.OMNIS_MACOS_HELPER
  closeLiveHelperSession()
})
afterEach(() => closeLiveHelperSession())

describe('T-406 Windows grade-A native and utility plans are accepted by the tools', () => {
  const nodes = windowsGradeANodes().filter((node) => node.capability.startsWith('native.') || node.capability.startsWith('util.'))
  const tools = new Map(createNativeOsRegistry().tools.map((tool) => [tool.id, tool]))

  it('there are native and utility nodes to check', () => {
    expect(nodes.length).toBeGreaterThanOrEqual(8)
  })

  for (const node of nodes) {
    it(`${node.task.id}/${node.nodeId} (${node.capability})`, async () => {
      const tool = tools.get(node.capability)
      expect(tool, `${node.capability} is registered`).toBeDefined()
      const result = await tool!.run(node.args, { dryRun: true, idempotencyKey: undefined, signal: undefined })
      expect(result.error?.explanation ?? '', JSON.stringify(node.args)).not.toMatch(SCHEMA)
    })
  }

  it('the check can fail: an argument the tool does not take is a schema error', async () => {
    const volume = tools.get('native.audio.set_volume')!
    const result = await volume.run({ action: 'set', level: 10, tier: 0 }, { dryRun: true, idempotencyKey: undefined, signal: undefined })
    expect(result.error?.explanation ?? '').toMatch(SCHEMA)
  })
})
