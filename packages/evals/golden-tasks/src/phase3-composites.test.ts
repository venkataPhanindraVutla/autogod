import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { evaluateGraph } from '../../../harness/src/policy/index.js'
import { loadGoldenTasks } from './load.js'
import type { GoldenTask, TaskNode } from './schema.js'
import { alignGoldenTask } from './test-support/alignment.js'
import { loadToolSource } from './test-support/tool-source.js'

// T-306 gate-3 composites: UC-CMP-001 (meeting prep) and UC-CMP-003 (media packaging).
const tasksDir = path.join(import.meta.dirname, '../fixtures/phase-3-composites/tasks')
const traceability = path.join(import.meta.dirname, '../../../../docs/traceability.md')
const context = { roots: ['/tmp/work'], orgDomains: [] as string[] }

function ancestors(task: GoldenTask, node: TaskNode): Set<string> {
  const byId = new Map(task.graph.nodes.map((item) => [item.id, item]))
  const out = new Set<string>()
  const walk = (current: TaskNode): void => {
    for (const dep of current.depends_on) {
      if (out.has(dep)) continue
      out.add(dep)
      const next = byId.get(dep)
      if (next) walk(next)
    }
  }
  walk(node)
  return out
}

const policyNodes = (task: GoldenTask) =>
  task.graph.nodes.map((node) => ({ id: node.id, capability: node.capability, args: node.args }))

describe('T-306 composite golden tasks', () => {
  const tasks = loadGoldenTasks(tasksDir)
  const sources = loadToolSource()
  const cmp1 = tasks.find((task) => task.id === 'uc-cmp-001')!
  const cmp3 = tasks.find((task) => task.id === 'uc-cmp-003')!

  it('CMP-001 and CMP-003 align with tool code, no pending ids', () => {
    expect(tasks.map((task) => task.id)).toEqual(['uc-cmp-001', 'uc-cmp-003'])
    for (const task of tasks) {
      expect(task.pending_capabilities, task.id).toEqual([])
      const report = alignGoldenTask(task, sources)
      expect(report, task.id).toMatchObject({ aligned: true, pending: [], missing: [], wrongTier: [], stalePending: [] })
      expect(task.phrasings.length, task.id).toBeGreaterThanOrEqual(3)
      for (const node of task.graph.nodes) {
        expect(node.risk_tier, `${task.id}/${node.id}`).toBe(node.capability.tier)
        expect(node.postcondition, `${task.id}/${node.id}`).toBeDefined()
        expect(node.capability.rungs, `${task.id}/${node.id}`).not.toContain('T5')
      }
    }
  })

  it('CMP-001 runs calendar, then files and mail, then the doc, then Notes, then the join', () => {
    expect(cmp1.graph.nodes.map((node) => node.capability.id)).toEqual([
      'util.calendar.run',
      'files.search.query',
      'comms.message.search',
      'docs.docx.create',
      'native.app.launch_quit',
      'comms.meeting.join',
    ])
    const byId = new Map(cmp1.graph.nodes.map((node) => [node.id, node]))
    expect(byId.get('files')?.depends_on).toEqual(['calendar'])
    expect(byId.get('mail')?.depends_on).toEqual(['calendar'])
    expect(byId.get('brief')?.depends_on).toEqual(['files', 'mail'])
    expect(byId.get('notes')?.depends_on).toEqual(['brief'])
    const join = byId.get('join')!
    expect(ancestors(cmp1, join)).toEqual(new Set(['calendar', 'files', 'mail', 'brief', 'notes']))
  })

  it('CMP-001 join is tier 2, needs the per-meeting armed consent, and the link is an exact target', () => {
    const join = cmp1.graph.nodes.find((node) => node.id === 'join')!
    expect(join.capability.tier).toBe(2)
    expect(join.precondition).toEqual({ field: 'meeting_armed', equals: true })
    const pass = evaluateGraph(policyNodes(cmp1), { ...context, tier2Mode: 'ask' })
    const decision = pass.decisions.find((item) => item.nodeId === 'join')!
    expect(decision).toMatchObject({ tier: 2, confirmation: 'confirm', targets: ['https://zoom.us/j/123456789'] })
    expect(pass.decisions.filter((item) => item.tier >= 3)).toEqual([])
  })

  it('CMP-003 uses files.convert.av, media.image.edit and the browser, and ends at a draft', () => {
    const ids = cmp3.graph.nodes.map((node) => node.capability.id)
    expect(ids).toEqual(expect.arrayContaining(['files.convert.av', 'media.image.edit', 'browser.page.navigate', 'browser.page.upload']))
    const vertical = cmp3.graph.nodes.find((node) => node.id === 'vertical')!
    expect(vertical.args).toMatchObject({ width: 1080, height: 1920, container: 'mp4' })
    const attach = cmp3.graph.nodes.find((node) => node.id === 'attach')!
    expect(ancestors(cmp3, attach)).toEqual(new Set(['find', 'vertical', 'thumb', 'open', 'snapshot']))
    // The last node reads the draft back; nothing depends on it, and it is read-only.
    const leaves = cmp3.graph.nodes.filter((node) => !cmp3.graph.nodes.some((other) => other.depends_on.includes(node.id)))
    expect(leaves.map((node) => node.id)).toEqual(['verify'])
    expect(leaves[0]!.capability.tier).toBe(0)
  })

  it('CMP-003 trims to 10 s, replaces the audio with the MP3, and stays aligned with no pending ids', () => {
    const vertical = cmp3.graph.nodes.find((node) => node.id === 'vertical')!
    expect(vertical.args).toMatchObject({
      trim: { start_s: 0, duration_s: 10 },
      audio: { replace_with: '/tmp/work/Media/soundtrack.mp3' },
      width: 1080,
      height: 1920,
    })
    expect(cmp3.pending_capabilities).toEqual([])
    expect(alignGoldenTask(cmp3, sources)).toMatchObject({ aligned: true, pending: [] })
  })

  it('CMP-003 has no publish node: no id, node id, label or phrasing asks to publish', () => {
    for (const node of cmp3.graph.nodes) {
      expect(node.id).not.toMatch(/publish|post-now|submit/i)
      expect(node.capability.id).not.toMatch(/publish/i)
      expect(JSON.stringify(node.args)).not.toMatch(/publish/i)
    }
    expect(cmp3.phrasings.some((text) => /draft/i.test(text))).toBe(true)
  })

  it('CMP-003 policy: the clean graph stays at its declared tiers, upload is tier 2, nothing is tier 3', () => {
    const pass = evaluateGraph(policyNodes(cmp3), context)
    expect(pass.decisions.map((item) => item.tier)).toEqual(cmp3.graph.nodes.map((node) => node.capability.tier))
    expect(pass.decisions.filter((item) => item.tier >= 3)).toEqual([])
    expect(pass.decisions.find((item) => item.nodeId === 'attach')).toMatchObject({ tier: 2, voiceCanApprove: false })
  })

  const click = (action_label: string, page_url = 'https://studio.example.com/upload', trigger = 'payment_or_purchase') => ({
    id: 'click',
    capability: {
      id: 'browser.page.click',
      tier: 1,
      rungs: ['T3'],
      dry_run: true,
      idempotency_key: 'browser.page.click',
      tier_escalation: [{ trigger, raise_to: 3 }],
    },
    args: { ref: 'e20', page_url, action_label },
  })

  it('T-022 CMP-003 policy: a real Publish click on the upload page is tier 3 via publish_or_post, and Save draft stays tier 1', () => {
    for (const label of ['Publish', 'Post', 'Go live', 'Make public']) {
      const decision = evaluateGraph([click(label, undefined, 'publish_or_post')], context).decisions[0]!
      expect(decision, label).toMatchObject({ baseTier: 1, tier: 3, confirmation: 'confirm', voiceCanApprove: false })
      expect(decision.escalations, label).toEqual(['publish_or_post'])
    }
    for (const label of ['Save draft', 'Preview']) {
      expect(evaluateGraph([click(label, undefined, 'publish_or_post')], context).decisions[0], label).toMatchObject({ tier: 1, confirmation: 'auto' })
    }
  })

  it('CMP-003 policy: a payment-label click on the upload page is tier 3 and voice cannot approve it', () => {
    for (const label of ['Buy promotion', 'Pay to boost', 'Subscribe', 'Complete order']) {
      const decision = evaluateGraph([click(label)], context).decisions[0]!
      expect(decision, label).toMatchObject({ baseTier: 1, tier: 3, confirmation: 'confirm', voiceCanApprove: false })
      expect(decision.escalations, label).toEqual(['payment_or_purchase'])
    }
    // The same click with a neutral label stays at tier 1.
    expect(evaluateGraph([click('Next')], context).decisions[0]).toMatchObject({ tier: 1, confirmation: 'auto' })
  })

  it('CMP-003 policy: an upload or a click on a checkout-style page is tier 3', () => {
    const upload = cmp3.graph.nodes.find((node) => node.id === 'attach')!
    const moved = { id: upload.id, capability: upload.capability, args: { ...upload.args, page_url: 'https://studio.example.com/checkout/upload' } }
    expect(evaluateGraph([moved], context).decisions[0]).toMatchObject({ baseTier: 2, tier: 3, voiceCanApprove: false })
    expect(evaluateGraph([click('Next', 'https://studio.example.com/billing')], context).decisions[0]?.tier).toBe(3)
  })

  it('traceability rows CMP-001 and CMP-003 carry real ids, the golden task and the rungs', () => {
    const rows = new Map<string, string[]>()
    for (const line of readFileSync(traceability, 'utf8').split('\n')) {
      if (line.startsWith('| UC-CMP-')) {
        const cells = line.split('|').map((cell) => cell.trim())
        rows.set(cells[1] as string, cells)
      }
    }
    for (const task of tasks) {
      const uc = task.id.toUpperCase()
      const cells = rows.get(uc) as string[]
      expect(cells, uc).toBeDefined()
      expect(cells[7], uc).toBe(task.id)
      expect(existsSync(path.join(tasksDir, `${cells[7]}.json`)), uc).toBe(true)
      expect(cells[8], uc).toMatch(/^Built/)
      const listed = (cells[3] as string).split(',').map((id) => id.trim())
      const used = [...new Set(task.graph.nodes.map((node) => node.capability.id))]
      expect([...listed].sort(), uc).toEqual([...used].sort())
      const rungs = new Set(task.graph.nodes.flatMap((node) => node.capability.rungs))
      expect(new Set((cells[4] as string).match(/T[0-5]/g) ?? []), uc).toEqual(rungs)
    }
  })
})
