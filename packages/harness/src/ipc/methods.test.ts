import { describe, expect, it } from 'vitest'
import { IPC_METHODS, TaskConfirmParamsSchema, TaskEventSchema, TaskSubmitParamsSchema, parseTaskEvent } from './index.js'

describe('T-020 ipc schemas', () => {
  it('every task method has a strict params schema', () => {
    expect(Object.keys(IPC_METHODS).filter((name) => name.startsWith('task.')).sort()).toEqual(['task.answer', 'task.cancel', 'task.confirm', 'task.list', 'task.reject', 'task.resume_human', 'task.save_recipe', 'task.status', 'task.steer', 'task.submit'])
    expect(TaskSubmitParamsSchema.safeParse({ text: 'x', source: 'text', persona: 'p' }).success).toBe(false)
    expect(TaskSubmitParamsSchema.safeParse({ text: 'x', source: 'carrier-pigeon' }).success).toBe(false)
    expect(TaskConfirmParamsSchema.safeParse({ task_id: 't', node_ids: ['a', 'a'], method: 'click' }).success).toBe(false)
    expect(IPC_METHODS['task.list'].params.parse({}).limit).toBe(50)
  })

  it('events are strict and capped', () => {
    const base = { task_id: 't', at: 'now' }
    expect(parseTaskEvent({ type: 'task.refused', payload: { ...base, reason: 'no' } })?.type).toBe('task.refused')
    expect(parseTaskEvent({ type: 'task.refused', payload: { ...base, reason: 'x'.repeat(1000) } })).toBeNull()
    expect(parseTaskEvent({ type: 'task.refused', payload: { ...base, reason: 'no', body: 'file body' } })).toBeNull()
    expect(parseTaskEvent({ type: 'ping', payload: {} })).toBeNull()
    expect(TaskEventSchema.options).toHaveLength(11)
  })
})
