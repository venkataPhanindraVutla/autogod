import type { IpcHandlers } from '../ipc/index.js'
import type { TaskRuntime } from './runtime.js'

/** Binds the runtime to the IPC method table. The server validates params and results around these. */
export function createTaskHandlers(runtime: TaskRuntime): IpcHandlers {
  return {
    'task.submit': (params) => runtime.submit(params),
    'task.answer': (params) => runtime.answer(params),
    'task.steer': (params) => runtime.steer(params),
    'task.confirm': (params) => runtime.confirm(params),
    'task.reject': (params) => runtime.reject(params),
    'task.resume_human': (params) => runtime.resumeHuman(params),
    'task.cancel': (params) => runtime.cancel(params),
    'task.save_recipe': (params) => runtime.saveRecipe(params),
    'task.status': (params) => runtime.status(params),
    'task.list': (params) => runtime.list(params),
  }
}
