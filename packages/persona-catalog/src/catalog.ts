import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import {
  PERSONA_IDS,
  PersonaCatalogError,
  parsePersona,
  parseVoiceConfig,
  type Persona,
  type PersonaId,
  type VoiceConfig,
} from './schema.js'

const ROOT = path.join(import.meta.dirname, '..')

function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as unknown
  } catch {
    throw new PersonaCatalogError(`not readable json: ${path.basename(file)}`)
  }
}

export type PersonaCatalog = ReadonlyMap<PersonaId, Persona>

/** Loads and validates every `*.json` in the directory; all ten personas must be present. */
export function loadCatalog(directory: string = path.join(ROOT, 'personas')): PersonaCatalog {
  const catalog = new Map<PersonaId, Persona>()
  for (const name of readdirSync(directory).filter((n) => n.endsWith('.json')).sort()) {
    const persona = parsePersona(readJson(path.join(directory, name)))
    if (catalog.has(persona.id)) throw new PersonaCatalogError(`duplicate persona id ${persona.id}`)
    catalog.set(persona.id, persona)
  }
  const missing = PERSONA_IDS.filter((id) => !catalog.has(id))
  if (missing.length > 0) throw new PersonaCatalogError(`missing personas: ${missing.join(', ')}`)
  return catalog
}

export function loadVoiceConfig(file: string = path.join(ROOT, 'voices.json')): VoiceConfig {
  return parseVoiceConfig(readJson(file))
}

export function getPersona(catalog: PersonaCatalog, id: PersonaId): Persona {
  const persona = catalog.get(id)
  if (!persona) throw new PersonaCatalogError(`unknown persona ${id}`)
  return persona
}
