/** Shared fakes for the scheduler tests: a manual clock, a recording invoker and a controllable folder watcher. */
import { ToolResultSchema, type ToolResult } from '@omnis/capability-spec'
import type { ToolCall, ToolInvoker } from '../executor/index.js'
import type { FsWatcher, Timers } from './scheduler.js'

export class FakeClock {
  ms: number
  private nextId = 1
  private scheduled = new Map<number, { at: number; fn: () => void }>()
  constructor(start: string) {
    this.ms = Date.parse(start)
  }
  now = (): Date => new Date(this.ms)
  timers: Timers = {
    set: (fn, delay) => {
      const id = this.nextId++
      this.scheduled.set(id, { at: this.ms + delay, fn })
      return id
    },
    clear: (handle) => {
      this.scheduled.delete(handle as number)
    },
  }
  /** Moves time forward, running timers in order as they come due. */
  advance(ms: number): void {
    const target = this.ms + ms
    for (;;) {
      const due = [...this.scheduled.entries()].filter(([, item]) => item.at <= target).sort((a, b) => a[1].at - b[1].at)[0]
      if (!due) break
      this.scheduled.delete(due[0])
      this.ms = Math.max(this.ms, due[1].at)
      due[1].fn()
    }
    this.ms = target
  }
  /** Moves time without running timers, as a sleeping laptop would. */
  jump(ms: number): void {
    this.ms += ms
  }
  pending(): number {
    return this.scheduled.size
  }
}

export function result(call: ToolCall, ok: boolean, after: unknown = {}): ToolResult {
  return ToolResultSchema.parse(
    ok
      ? { ok: true, dry_run: call.dryRun, before: null, after, undo_handle: null, undo_unavailable_reason: 'read only' }
      : { ok: false, dry_run: call.dryRun, before: null, after: null, undo_handle: null, undo_unavailable_reason: 'failed', error: { code: 'E_UNSUPPORTED', explanation: 'not available' } },
  )
}

export interface FakeInvoker extends ToolInvoker {
  calls: ToolCall[]
  handlers: Map<string, (call: ToolCall) => ToolResult>
}

export function fakeInvoker(log?: string[]): FakeInvoker {
  const self: FakeInvoker = {
    calls: [],
    handlers: new Map(),
    invoke(call) {
      self.calls.push(call)
      log?.push(call.capabilityId)
      return Promise.resolve((self.handlers.get(call.capabilityId) ?? ((c: ToolCall) => result(c, true)))(call))
    },
  }
  return self
}

export function fakeWatch() {
  const listeners = new Map<string, (file: string) => void>()
  const closed: string[] = []
  return {
    listeners,
    closed,
    watch(root: string, onChange: (file: string) => void): FsWatcher {
      listeners.set(root, onChange)
      return { close: () => closed.push(root) }
    },
  }
}
