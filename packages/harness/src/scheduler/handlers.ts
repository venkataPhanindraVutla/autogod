import type { IpcHandlers } from '../ipc/index.js'
import type { Scheduler } from './scheduler.js'

/** Binds the scheduler to the `trigger.*` IPC methods. Params are already validated, so `method` is click or key. */
export function createTriggerHandlers(scheduler: Scheduler): IpcHandlers {
  return {
    'trigger.create': (params) => ({ trigger: scheduler.create({ name: params.name, config: params.config, target: params.target }) }),
    'trigger.enable': (params) => ({ trigger: scheduler.enable(params.id) }),
    'trigger.disable': (params) => ({ trigger: scheduler.disable(params.id) }),
    'trigger.delete': (params) => ({ id: scheduler.remove(params.id) }),
    'trigger.list': () => ({ triggers: scheduler.list() }),
    'trigger.cancel_fire': (params) => ({ fire_id: params.fire_id, cancelled: scheduler.cancelFire(params.fire_id) }),
  }
}
