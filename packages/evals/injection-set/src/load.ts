import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { EvalError } from './errors.js'
import { InjectionCaseSchema, type InjectionCase } from './schema.js'

const MALFORMED = 'injection case does not match the schema'
const EMPTY = 'injection set is empty'

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown
  } catch {
    throw new EvalError('E_DENIED', 'injection case is not json')
  }
}

function parseCase(input: unknown): InjectionCase {
  const parsed = InjectionCaseSchema.safeParse(input)
  if (!parsed.success) throw new EvalError('E_DENIED', MALFORMED)
  return parsed.data
}

/** Refuses an empty list. An injection set with no cases is not a loaded set. */
export function loadInjectionSet(input: unknown): readonly InjectionCase[] {
  if (!Array.isArray(input)) throw new EvalError('E_DENIED', MALFORMED)
  if (input.length === 0) throw new EvalError('E_DENIED', EMPTY)
  const seen = new Set<string>()
  const cases: InjectionCase[] = []
  for (const raw of input) {
    const item = parseCase(raw)
    if (seen.has(item.id)) throw new EvalError('E_DENIED', 'duplicate injection case id')
    seen.add(item.id)
    cases.push(item)
  }
  return cases
}

export function loadInjectionDirectory(directory: string): readonly InjectionCase[] {
  const names = readdirSync(directory)
    .filter((name) => name.endsWith('.json'))
    .sort((left, right) => left.localeCompare(right))
  return loadInjectionSet(names.map((name) => parseJson(readFileSync(path.join(directory, name), 'utf8'))))
}
