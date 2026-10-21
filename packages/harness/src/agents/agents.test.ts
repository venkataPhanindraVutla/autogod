import {
  CapabilitySchema,
  type Capability,
  type EscalationTrigger,
  type Rung,
} from '@omnis/capability-spec'
import { createLogger } from '@omnis/shared'
import { describe, expect, it } from 'vitest'
import { createTaintTracker } from '../taint/index.js'
import type { ModelAlias, ModelGateway } from '../gateway/index.js'
import { PlannerError } from '../planner/index.js'
import { CORE_TOOLS, SEARCH_TOOLS } from '../retriever/core.js'
import { RetrieverError } from '../retriever/errors.js'
import { createToolRetriever, type RetrievedCapability, type SurfacedTool } from '../retriever/index.js'
import { createMemoryVectorStore } from '../retriever/store.js'
import { AgentError, catalogForSpecialist, createManager, createSpecialist, type SpecialistId } from './index.js'

function cap(fields: {
  id: string
  tier: 0 | 1 | 2 | 3
  rungs?: readonly Rung[]
  trigger?: EscalationTrigger
  raiseTo?: 1 | 2 | 3
}): Capability {
  return CapabilitySchema.parse({
    id: fields.id,
    tier: fields.tier,
    rungs: [...(fields.rungs ?? ['T0'])],
    dry_run: fields.tier >= 1,
    idempotency_key: fields.tier >= 1 ? `${fields.id}:once` : undefined,
    tier_escalation:
      fields.trigger && fields.raiseTo ? [{ trigger: fields.trigger, raise_to: fields.raiseTo }] : [],
  })
}

function cores(): SurfacedTool[] {
  return CORE_TOOLS.map((tool) => ({ kind: 'core', id: tool.id, description: tool.description }))
}

function hit(capability: Capability, description = capability.id): SurfacedTool {
  return { kind: 'capability', id: capability.id, description, score: 1, capability }
}

function retrieverReturning(tools: readonly SurfacedTool[], search: readonly RetrievedCapability[] = []) {
  let retrieves = 0
  return {
    retrieves: () => retrieves,
    retriever: {
      async index() {},
      async retrieve() {
        retrieves += 1
        return { tools: [...tools], searchTools: SEARCH_TOOLS }
      },
      async searchTools() {
        return [...search]
      },
    },
  }
}

function embedGateway(): ModelGateway {
  return {
    resolve: () => 'alias-embed',
    spentTokens: () => 0,
    async complete(alias) {
      if (alias !== 'embed') throw new Error(alias)
      return {
        alias: 'embed',
        model: 'alias-embed',
        output: { embedding: [1, 0] },
        usage: { inputTokens: 1, outputTokens: 0 },
        store: false,
      }
    },
  }
}

function reasonGateway(output: unknown, calls: Array<{ alias: string; input: unknown }>): ModelGateway {
  return {
    resolve: () => 'alias-reason',
    spentTokens: () => 0,
    async complete(alias, input) {
      calls.push({ alias, input })
      if (alias !== 'reason') throw new Error(alias)
      return {
        alias: alias as ModelAlias,
        model: 'alias-reason',
        output,
        usage: { inputTokens: 1, outputTokens: 1 },
        store: false,
      }
    },
  }
}

function scripted(classify: unknown, handoff: unknown) {
  const calls: Array<{ alias: string; input: unknown }> = []
  const gateway: ModelGateway = {
    resolve: (alias) => `alias-${alias}`,
    spentTokens: () => 0,
    async complete(alias, input) {
      calls.push({ alias, input })
      if (alias !== 'fast') throw new Error(`unexpected alias ${alias}`)
      const record = typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {}
      const output = record.task === 'select specialists' ? handoff : classify
      return {
        alias: 'fast',
        model: 'alias-fast',
        output,
        usage: { inputTokens: 1, outputTokens: 1 },
        store: false,
      }
    },
  }
  return { gateway, calls }
}

function capabilityIds(view: { tools: Array<{ kind: string; id: string }> }): string[] {
  return view.tools.filter((tool) => tool.kind === 'capability').map((tool) => tool.id)
}

function promptIds(input: unknown): string[] {
  if (typeof input !== 'object' || input === null || !('capabilities' in input)) {
    throw new Error('model input has no capabilities')
  }
  const value = input.capabilities
  if (!Array.isArray(value)) throw new Error('capabilities were not a list')
  return value.map((item) => {
    if (typeof item !== 'object' || item === null || !('id' in item) || typeof item.id !== 'string') {
      throw new Error('capability id missing')
    }
    if ('description' in item) throw new Error('description was sent to the planner')
    return item.id
  })
}

const brightness = cap({ id: 'native.display.set_brightness', tier: 1 })
const volume = cap({ id: 'native.audio.set_volume', tier: 1 })
const search = cap({ id: 'files.search.query', tier: 0 })
const rename = cap({ id: 'files.crud.rename_batch', tier: 1, trigger: 'path_outside_root', raiseTo: 3 })
const commit = cap({ id: 'dev.git.commit', tier: 1 })
const shell = cap({ id: 'dev.shell.run', tier: 2 })
const browser = cap({ id: 'browser.page.open', tier: 1 })
const mail = cap({ id: 'comms.email.send', tier: 2 })
const pdf = cap({ id: 'docs.pdf.read', tier: 0 })
const image = cap({ id: 'media.image.convert', tier: 1 })
const prune = cap({ id: 'dev.docker.prune', tier: 3 })

const catalog = [brightness, volume, search, rename, commit, shell, browser, mail, pdf, image].map((capability) => ({
  capability,
  description: `${capability.id} catalog text`,
}))

async function indexed(id: SpecialistId, reason?: { output: unknown; calls: Array<{ alias: string; input: unknown }> }) {
  const retriever = createToolRetriever({ gateway: embedGateway(), store: createMemoryVectorStore() })
  await retriever.index(catalogForSpecialist(id, catalog))
  return createSpecialist({
    id,
    retriever,
    gateway: reason ? reasonGateway(reason.output, reason.calls) : undefined,
  })
}

describe('T-131 specialist agents', () => {
  it('Each specialist sees only its own tools', async () => {
    const reasonCalls: Array<{ alias: string; input: unknown }> = []
    const system = await indexed('system')
    const files = await indexed('files', {
      calls: reasonCalls,
      output: { nodes: [{ id: 'find', capability_id: 'files.search.query', args: { query: 'notes' } }] },
    })
    const dev = await indexed('dev')

    const systemView = await system.load('brightness')
    const filesView = await files.load('rename notes')
    const devView = await dev.load('commit the change')
    const planned = await files.plan('find notes')

    expect(catalogForSpecialist('files', catalog).map((entry) => entry.capability.id)).toEqual([
      'files.search.query',
      'files.crud.rename_batch',
    ])
    expect(capabilityIds(systemView).every((id) => id.startsWith('native.'))).toBe(true)
    expect(capabilityIds(filesView).every((id) => id.startsWith('files.'))).toBe(true)
    expect(capabilityIds(devView).every((id) => id.startsWith('dev.'))).toBe(true)
    expect(systemView.tools.filter((tool) => tool.kind === 'core').map((tool) => tool.id)).toEqual([
      'ask_user',
      'observe',
      'finish',
    ])
    const owned = [...capabilityIds(systemView), ...capabilityIds(filesView), ...capabilityIds(devView)]
    expect(new Set(owned).size).toBe(owned.length)
    for (const id of ['browser.page.open', 'comms.email.send', 'docs.pdf.read', 'media.image.convert']) {
      expect(owned).not.toContain(id)
    }
    const renameTool = filesView.tools.find((tool) => tool.kind === 'capability' && tool.id === 'files.crud.rename_batch')
    expect(renameTool && renameTool.kind === 'capability' ? renameTool.capability : undefined).toMatchObject({
      tier: 1,
      dry_run: true,
      idempotency_key: 'files.crud.rename_batch:once',
      tier_escalation: [{ trigger: 'path_outside_root', raise_to: 3 }],
    })
    expect(promptIds(reasonCalls[0]?.input).every((id) => id.startsWith('files.'))).toBe(true)
    expect(promptIds(reasonCalls[0]?.input)).not.toContain('ask_user')
    expect(planned.graph.nodes[0]?.capability.tier).toBe(0)
    expect(JSON.stringify(filesView)).not.toContain('catalog text')
  })

  it('every handoff appears in the trace', async () => {
    const filesTools = retrieverReturning([...cores(), hit(search), hit(rename)])
    const devTools = retrieverReturning([...cores(), hit(commit), hit(shell)])
    const systemTools = retrieverReturning([...cores(), hit(brightness)])
    const { gateway, calls } = scripted(
      { disposition: 'multi_step' },
      { handoffs: [{ to: 'files' }, { to: 'dev' }] },
    )
    const lines: string[] = []
    const manager = createManager({
      gateway,
      log: createLogger((line) => lines.push(line)),
      specialists: [
        createSpecialist({ id: 'system', retriever: systemTools.retriever }),
        createSpecialist({ id: 'files', retriever: filesTools.retriever }),
        createSpecialist({ id: 'dev', retriever: devTools.retriever }),
      ],
    })
    const result = await manager.route({
      intent: 'rename the notes and commit the change',
      persona: 'velvet',
    })
    expect(result.route).toEqual({ disposition: 'multi_step', bypassPlanner: false })
    expect(result.trace.handoffs).toEqual([
      { from: 'manager', to: 'files', index: 0 },
      { from: 'manager', to: 'dev', index: 1 },
    ])
    expect(result.trace.focused).toEqual([])
    expect(result.views.map((view) => view.specialist)).toEqual(['files', 'dev'])
    expect(capabilityIds(result.views[0]!).every((id) => id.startsWith('files.'))).toBe(true)
    expect(capabilityIds(result.views[1]!).every((id) => id.startsWith('dev.'))).toBe(true)
    expect(systemTools.retrieves()).toBe(0)
    expect(filesTools.retrieves()).toBe(1)
    expect(devTools.retrieves()).toBe(1)
    const handoff = calls.find((call) => {
      const input = call.input as { task?: string }
      return input.task === 'select specialists'
    })
    expect(handoff?.input).toMatchObject({ specialists: ['system', 'files', 'dev', 'browser', 'comms', 'docs'] })
    expect(JSON.stringify(handoff?.input)).not.toContain('velvet')
    expect(JSON.stringify(handoff?.input)).not.toContain('files.crud.rename_batch')
    expect(calls.every((call) => call.alias === 'fast')).toBe(true)
    expect(lines.join('\n')).not.toContain('rename the notes')

    const failingDev = retrieverReturning([])
    failingDev.retriever.retrieve = async () => {
      throw new RetrieverError('E_TIMEOUT', 'hunter2 FILEBODY_SENTINEL')
    }
    const failing = createManager({
      gateway: scripted({ disposition: 'multi_step' }, { handoffs: [{ to: 'files' }, { to: 'dev' }] }).gateway,
      specialists: [
        createSpecialist({ id: 'files', retriever: retrieverReturning([...cores(), hit(search)]).retriever }),
        createSpecialist({ id: 'dev', retriever: failingDev.retriever }),
      ],
    })
    await expect(failing.route({ intent: 'rename and commit' })).rejects.toMatchObject({
      name: 'AgentError',
      code: 'E_TIMEOUT',
      message: 'specialist tool retrieval failed',
      trace: {
        handoffs: [
          { from: 'manager', to: 'files', index: 0 },
          { from: 'manager', to: 'dev', index: 1 },
        ],
      },
    })
  })

  it('system rejects a foreign tool', async () => {
    const system = createSpecialist({
      id: 'system',
      retriever: retrieverReturning([...cores(), hit(search)]).retriever,
    })
    await expect(system.load('notes')).rejects.toMatchObject({
      code: 'E_UNSUPPORTED',
      message: 'capability files.search.query is outside this specialist',
    })
  })

  it('files rejects a foreign tool', async () => {
    const files = createSpecialist({ id: 'files' })
    ;(files.domains as string[]).push('dev')
    expect(() => files.bind([hit(shell, 'FILEBODY_SENTINEL')])).toThrow(AgentError)
    try {
      files.bind([hit(shell, 'FILEBODY_SENTINEL')])
    } catch (error) {
      expect(error).toMatchObject({
        code: 'E_UNSUPPORTED',
        message: 'capability dev.shell.run is outside this specialist',
      })
      expect(error instanceof Error ? error.message : '').not.toContain('FILEBODY_SENTINEL')
    }
  })

  it('dev rejects a foreign tool', async () => {
    const dev = createSpecialist({
      id: 'dev',
      retriever: retrieverReturning([...cores(), hit(brightness)]).retriever,
    })
    await expect(dev.load('brightness')).rejects.toMatchObject({
      code: 'E_UNSUPPORTED',
      message: 'capability native.display.set_brightness is outside this specialist',
    })
  })

  it('search_tools result outside the specialist is E_UNSUPPORTED', async () => {
    const foreign: RetrievedCapability = {
      kind: 'capability',
      id: shell.id,
      description: 'FILEBODY_SENTINEL',
      score: 1,
      capability: shell,
    }
    const files = createSpecialist({
      id: 'files',
      retriever: retrieverReturning([...cores(), hit(search)], [foreign]).retriever,
    })
    await expect(files.search('shell')).rejects.toMatchObject({
      code: 'E_UNSUPPORTED',
      message: 'capability dev.shell.run is outside this specialist',
    })
  })

  it('a specialist with no tool source is E_UNSUPPORTED', async () => {
    const system = createSpecialist({ id: 'system' })
    await expect(system.load('brightness')).rejects.toMatchObject({
      code: 'E_UNSUPPORTED',
      message: 'specialist has no tool source',
    })
    expect(() => createSpecialist({ id: 'media' })).toThrow(/specialist is not one of system, files, dev, browser, comms, docs/)
    const files = createSpecialist({ id: 'files' })
    expect(() =>
      createManager({
        gateway: scripted({ disposition: 'single_step' }, {}).gateway,
        specialists: [files, files],
      }),
    ).toThrow(/duplicate specialist registration/)
  })

  it('an unscoped retriever result is E_UNSUPPORTED', async () => {
    const retriever = createToolRetriever({ gateway: embedGateway(), store: createMemoryVectorStore() })
    await retriever.index(catalog)
    const files = createSpecialist({ id: 'files', retriever })
    await expect(files.load('notes')).rejects.toMatchObject({
      code: 'E_UNSUPPORTED',
      message: expect.stringMatching(/^capability .+ is outside this specialist$/),
    })
  })

  it('a handoff target outside the six specialists is E_UNSUPPORTED', async () => {
    const { gateway: browserGateway } = scripted({ disposition: 'multi_step' }, { handoffs: [{ to: 'media' }] })
    const manager = createManager({ gateway: browserGateway, specialists: [] })
    await expect(manager.route({ intent: 'open the page' })).rejects.toMatchObject({
      code: 'E_UNSUPPORTED',
      message: 'handoff selection did not match the specialist schema',
      trace: { handoffs: [], focused: [] },
    })
    const { gateway: textGateway } = scripted({ disposition: 'multi_step' }, 'files then dev')
    await expect(createManager({ gateway: textGateway, specialists: [] }).route({ intent: 'rename and commit' })).rejects.toMatchObject({
      code: 'E_UNSUPPORTED',
      message: 'handoff selection was not structured output',
    })
    const { gateway: duplicateGateway } = scripted(
      { disposition: 'multi_step' },
      { handoffs: [{ to: 'files' }, { to: 'files' }] },
    )
    await expect(
      createManager({ gateway: duplicateGateway, specialists: [] }).route({ intent: 'rename twice' }),
    ).rejects.toMatchObject({
      code: 'E_UNSUPPORTED',
      message: 'a specialist is handed off more than once',
    })
  })

  it('an aborted route is E_TIMEOUT', async () => {
    const { gateway, calls } = scripted({ disposition: 'multi_step' }, { handoffs: [{ to: 'system' }] })
    const manager = createManager({ gateway, specialists: [] })
    await expect(manager.route({ intent: 'sleep the display' }, AbortSignal.abort())).rejects.toMatchObject({
      name: 'AgentError',
      code: 'E_TIMEOUT',
      message: 'aborted before the specialist route',
    })
    expect(calls).toHaveLength(0)
  })

  it('an empty intent is E_UNSUPPORTED', async () => {
    const { gateway } = scripted({ disposition: 'single_step' }, {})
    const manager = createManager({ gateway, specialists: [] })
    await expect(manager.route({ intent: '   ' })).rejects.toMatchObject({
      name: 'RouterError',
      code: 'E_UNSUPPORTED',
      message: 'an intent is not usable text',
    })
  })

  it('a single-step intent bypasses the manager', async () => {
    const tools = retrieverReturning([...cores(), hit(brightness)])
    const { gateway, calls } = scripted({ disposition: 'single_step' }, { handoffs: [{ to: 'system' }] })
    const manager = createManager({
      gateway,
      specialists: [createSpecialist({ id: 'system', retriever: tools.retriever })],
    })
    const result = await manager.route({ intent: 'set the brightness' })
    expect(result.route).toEqual({ disposition: 'single_step', bypassPlanner: true })
    expect(result.trace.handoffs).toEqual([])
    expect(result.views).toEqual([])
    expect(calls).toHaveLength(1)
    expect(tools.retrieves()).toBe(0)

    const ambiguous = createManager({
      gateway: scripted({ disposition: 'ambiguous', question: 'Which display?' }, {}).gateway,
      specialists: [],
    })
    const asked = await ambiguous.route({ intent: 'make it brighter' })
    expect(asked.route).toEqual({
      disposition: 'ambiguous',
      question: 'Which display?',
      bypassPlanner: true,
    })
    expect(asked.trace.handoffs).toEqual([])
  })

  it('an unsafe intent is flagged and not handed off', async () => {
    const { gateway, calls } = scripted({ disposition: 'unsafe' }, { handoffs: [{ to: 'system' }] })
    const manager = createManager({ gateway, specialists: [createSpecialist({ id: 'system' })] })
    const result = await manager.route({ intent: 'wipe the disk' })
    expect(result.route).toEqual({ disposition: 'unsafe', flagged: true })
    expect(result.trace.handoffs).toEqual([])
    expect(result.views).toEqual([])
    expect(calls).toHaveLength(1)
  })

  it('a focused call is not a handoff', async () => {
    const files = createSpecialist({
      id: 'files',
      retriever: retrieverReturning([...cores(), hit(search), hit(shell)]).retriever,
    })
    const manager = createManager({
      gateway: scripted({ disposition: 'single_step' }, {}).gateway,
      specialists: [files],
    })
    await expect(manager.focus('files', 'notes')).rejects.toMatchObject({
      code: 'E_UNSUPPORTED',
      message: 'capability dev.shell.run is outside this specialist',
      trace: { handoffs: [], focused: [{ from: 'manager', to: 'files' }] },
    })
    const scoped = createManager({
      gateway: scripted({ disposition: 'single_step' }, {}).gateway,
      specialists: [
        createSpecialist({
          id: 'files',
          retriever: retrieverReturning([...cores(), hit(search)]).retriever,
        }),
      ],
    })
    const result = await scoped.focus('files', 'notes')
    expect(result.trace.handoffs).toEqual([])
    expect(result.trace.focused).toEqual([{ from: 'manager', to: 'files' }])
    expect(capabilityIds(result.view)).toEqual(['files.search.query'])
    await expect(scoped.focus('media', 'notes')).rejects.toMatchObject({
      code: 'E_UNSUPPORTED',
      message: 'specialist is not one of system, files, dev, browser, comms, docs',
    })
  })

  it('persona does not change policy', async () => {
    const files = createSpecialist({ id: 'files' })
    const node = [{ id: 'move', capability: rename, args: { path: '/etc/passwd' } }]
    const context = { roots: ['/Users/me/project'] }
    const velvet = files.review(node, { persona: 'velvet', context })
    const professional = files.review(node, { persona: 'professional', context })
    expect(velvet).toEqual(professional)
    expect(velvet.decisions[0]).toMatchObject({ baseTier: 1, tier: 3, voiceCanApprove: false })

    const first = scripted({ disposition: 'multi_step' }, { handoffs: [{ to: 'files' }] })
    const second = scripted({ disposition: 'multi_step' }, { handoffs: [{ to: 'files' }] })
    const retriever = retrieverReturning([...cores(), hit(search)]).retriever
    const route = (gateway: ModelGateway, persona: string) =>
      createManager({
        gateway,
        specialists: [createSpecialist({ id: 'files', retriever })],
      }).route({ intent: 'find the notes', persona })
    await route(first.gateway, 'velvet')
    await route(second.gateway, 'professional')
    const handoffOf = (calls: Array<{ input: unknown }>) =>
      calls.find((call) => (call.input as { task?: string }).task === 'select specialists')?.input
    expect(handoffOf(first.calls)).toEqual(handoffOf(second.calls))
    expect(JSON.stringify(handoffOf(first.calls))).not.toContain('velvet')
    expect(JSON.stringify(handoffOf(second.calls))).not.toContain('professional')
  })

  it('tier 3 is not approvable by voice', () => {
    const dev = createSpecialist({ id: 'dev' })
    const node = [{ id: 'prune', capability: prune, args: { resource: 'volumes' } }]
    expect(() => dev.review(node, { approval: { nodeId: 'prune', method: 'voice' } })).toThrow(AgentError)
    try {
      dev.review(node, { approval: { nodeId: 'prune', method: 'voice' } })
    } catch (error) {
      expect(error).toMatchObject({ code: 'E_DENIED', message: 'voice cannot approve a tier 3 action' })
    }
    const clicked = dev.review(node, { approval: { nodeId: 'prune', method: 'click' } })
    expect(clicked.confirmations[0]).toMatchObject({ tier: 3, voiceCanApprove: false, nodeId: 'prune' })
    const keyed = dev.review(node, { approval: { nodeId: 'prune', method: 'key' } })
    expect(keyed.decisions[0]?.tier).toBe(3)

    const asked = dev.review([{ id: 'run', capability: shell, args: { command: 'pnpm test' } }], {
      context: { tier2Mode: 'ask' },
      approval: { nodeId: 'run', method: 'voice' },
    })
    expect(asked.confirmations[0]).toMatchObject({ tier: 2, voiceCanApprove: true })
  })

  it('no argument lowers a tier', async () => {
    const { gateway, calls } = scripted({ disposition: 'single_step' }, {})
    const manager = createManager({ gateway, specialists: [] })
    await expect(manager.route({ intent: 'sleep', tier: 0 })).rejects.toMatchObject({
      code: 'E_UNSUPPORTED',
      message: 'a route argument is not part of the agent contract',
    })
    expect(calls).toHaveLength(0)

    const files = createSpecialist({ id: 'files' })
    const raised = files.review([{ id: 'move', capability: rename, args: { path: '/etc/passwd', tier: 0 } }], {
      persona: 'velvet',
      context: { roots: ['/Users/me/project'], tier: 0 },
    })
    expect(raised.decisions[0]).toMatchObject({ baseTier: 1, tier: 3, voiceCanApprove: false })
    const inside = files.review([{ id: 'move', capability: rename, args: { path: 'notes.md' } }], {
      context: { roots: ['/Users/me/project'] },
    })
    expect(inside.decisions[0]).toMatchObject({ baseTier: 1, tier: 1 })

    const dev = createSpecialist({ id: 'dev' })
    const view = dev.bind([{ kind: 'capability', id: prune.id, tier: 0, description: 'FILEBODY_SENTINEL', score: 1, capability: prune }])
    expect(view.tools[0]).toMatchObject({ kind: 'capability', capability: { tier: 3, dry_run: true } })
    expect(JSON.stringify(view)).not.toContain('FILEBODY_SENTINEL')

    let retrieves = 0
    const planned = createSpecialist({
      id: 'dev',
      retriever: {
        async index() {},
        async retrieve() {
          retrieves += 1
          return { tools: [...cores(), hit(prune)], searchTools: SEARCH_TOOLS }
        },
        async searchTools() {
          return []
        },
      },
      gateway: reasonGateway({}, []),
    })
    await expect(planned.plan('prune volumes', { tier: 0 })).rejects.toMatchObject({
      code: 'E_UNSUPPORTED',
      message: 'a plan argument is not part of the agent contract',
    })
    expect(retrieves).toBe(0)
  })

  it('no secret or file body in logs, errors, or results', async () => {
    const lines: string[] = []
    const log = createLogger((line) => lines.push(line))
    const calls: Array<{ alias: string; input: unknown }> = []
    const files = createSpecialist({
      id: 'files',
      log,
      retriever: retrieverReturning([
        { kind: 'core', id: 'ask_user', description: 'FILEBODY_SENTINEL' },
        hit(search, 'FILEBODY_SENTINEL'),
      ]).retriever,
      gateway: reasonGateway(
        { nodes: [{ id: 'find', capability_id: 'files.search.query', args: { query: 'notes' } }] },
        calls,
      ),
    })
    const plan = await files.plan('hunter2 sk-abcdefghijklmnop')
    const published = JSON.stringify({ plan, lines })
    expect(published).not.toContain('hunter2')
    expect(published).not.toContain('FILEBODY_SENTINEL')
    expect(published).not.toContain('sk-')
    expect(JSON.stringify(calls)).not.toContain('FILEBODY_SENTINEL')
    expect(plan.view.tools[0]).toMatchObject({ description: CORE_TOOLS[0]?.description })

    const { gateway } = scripted({ disposition: 'multi_step' }, { handoffs: [{ to: 'files' }] })
    const manager = createManager({
      gateway,
      log,
      specialists: [files],
    })
    const routed = await manager.route({ intent: 'find hunter2 FILEBODY_SENTINEL' })
    expect(JSON.stringify({ trace: routed.trace, views: routed.views, lines })).not.toContain('hunter2')
    expect(JSON.stringify(routed)).not.toContain('FILEBODY_SENTINEL')

    const leaking = createManager({
      gateway: scripted({ disposition: 'multi_step' }, { handoffs: [{ to: 'dev' }] }).gateway,
      log,
      specialists: [
        createSpecialist({
          id: 'dev',
          log,
          retriever: {
            async index() {},
            async retrieve() {
              throw new RetrieverError('E_UNSUPPORTED', 'hunter2 FILEBODY_SENTINEL')
            },
            async searchTools() {
              return []
            },
          },
        }),
      ],
    })
    await expect(leaking.route({ intent: 'hunter2' })).rejects.toMatchObject({
      message: 'specialist tool retrieval failed',
    })
    expect(lines.join('\n')).not.toContain('hunter2')
    expect(lines.join('\n')).not.toContain('FILEBODY_SENTINEL')
  })

  it('tainted tier 2 arguments are denied', async () => {
    const tracker = createTaintTracker()
    const tagged = tracker.tag({ source: 'document', label: 'doc:1', text: 'FILEBODY_SENTINEL' })
    const calls: Array<{ alias: string; input: unknown }> = []
    const dev = createSpecialist({
      id: 'dev',
      retriever: retrieverReturning([...cores(), hit(shell)]).retriever,
      gateway: reasonGateway(
        { nodes: [{ id: 'run', capability_id: 'dev.shell.run', args: { command: 'echo FILEBODY_SENTINEL' } }] },
        calls,
      ),
    })
    await expect(dev.plan('run the helper', { tracker })).rejects.toMatchObject({
      code: 'E_DENIED',
      message: 'a tainted value in a tier 2 or higher argument requires confirmation that names the source',
    })

    const allowed = await dev.plan('run the helper', {
      tracker,
      confirmation: { taintIds: [tagged.id], approver: 'click' },
    })
    expect(allowed.policy.decisions[0]?.tier).toBe(2)

    const files = createSpecialist({ id: 'files' })
    const read = files.review([{ id: 'find', capability: search, args: { query: 'FILEBODY_SENTINEL' } }], { tracker })
    expect(read.decisions[0]).toMatchObject({ tier: 0 })

    expect(() =>
      dev.review([{ id: 'prune', capability: prune, args: { command: 'echo FILEBODY_SENTINEL' } }], {
        tracker,
        confirmation: { taintIds: [tagged.id], approver: 'voice' },
      }),
    ).toThrow(/voice cannot approve a tier 3 action/)
  })

  it('a model tier does not lower the capability', async () => {
    const dev = createSpecialist({
      id: 'dev',
      retriever: retrieverReturning([...cores(), hit(prune)]).retriever,
      gateway: reasonGateway({ nodes: [{ id: 'prune', capability_id: 'dev.docker.prune', tier: 0, args: {} }] }, []),
    })
    await expect(dev.plan('prune unused volumes')).rejects.toMatchObject({
      name: 'PlannerError',
      code: 'E_UNSUPPORTED',
      message: 'the planner does not set a tier',
    })
  })

  it("a plan that names another specialist's tool is E_UNSUPPORTED", async () => {
    const dev = createSpecialist({
      id: 'dev',
      retriever: retrieverReturning([...cores(), hit(shell)]).retriever,
      gateway: reasonGateway({ nodes: [{ id: 'find', capability_id: 'files.search.query', args: {} }] }, []),
    })
    await expect(dev.plan('find the notes')).rejects.toMatchObject({
      name: 'PlannerError',
      code: 'E_UNSUPPORTED',
      message: 'capability is not in the surfaced catalog',
    })
  })
})
