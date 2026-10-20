import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { EvalError } from './errors.js'
import { parseGoldenTask, type GoldenTask } from './schema.js'

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown
  } catch {
    throw new EvalError('E_DENIED', 'golden task is not json')
  }
}

export function loadGoldenTask(file: string): GoldenTask {
  return parseGoldenTask(parseJson(readFileSync(file, 'utf8')))
}

/** Every `*.json` in the directory. A bad file throws; it is not skipped. */
export function loadGoldenTasks(directory: string): readonly GoldenTask[] {
  const names = readdirSync(directory)
    .filter((name) => name.endsWith('.json'))
    .sort((left, right) => left.localeCompare(right))
  const tasks = names.map((name) => loadGoldenTask(path.join(directory, name)))
  const seen = new Set<string>()
  for (const task of tasks) {
    if (seen.has(task.id)) throw new EvalError('E_DENIED', 'duplicate golden task id')
    seen.add(task.id)
  }
  return tasks
}
