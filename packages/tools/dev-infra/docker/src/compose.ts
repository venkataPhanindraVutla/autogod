/**
 * Compose files are YAML and this package cannot add a parser dependency.
 * The subset is indentation, maps, and scalar lists. Anything else is
 * E_UNSUPPORTED so a missed anchor or fold cannot hide an env value.
 */
const MAX = 1_048_576

export interface ComposeModel {
  services: readonly string[]
  volumes: readonly string[]
  env_names: readonly string[]
  env_files: readonly string[]
}

export type ComposeParsed = { ok: true; model: ComposeModel } | { ok: false }

interface Event {
  indent: number
  kind: 'key' | 'item'
  key: string
  value: string | null
}

type Node = { kind: 'map'; map: Map<string, Node | string> } | { kind: 'list'; list: string[] }

function stripComment(line: string): string {
  let quote: '"' | "'" | null = null
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i]
    if (quote) {
      if (c === quote) quote = null
      continue
    }
    if (c === '"' || c === "'") {
      quote = c
      continue
    }
    if (c === '#') return line.slice(0, i)
  }
  return line
}

function unquote(value: string): string | null {
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    if (value.length < 2) return null
    return value.slice(1, -1)
  }
  if (/['"#]/.test(value)) return null
  return value
}

function eventsOf(text: string): Event[] | null {
  let body = text
  if (body.charCodeAt(0) === 0xfeff) body = body.slice(1)
  if (body.length > MAX || body.includes('\0') || body.includes('\t')) return null
  const events: Event[] = []
  for (const raw of body.split(/\r?\n/)) {
    const line = stripComment(raw).replace(/ +$/g, '')
    if (line.trim().length === 0) continue
    const indent = line.length - line.trimStart().length
    if (indent % 2 !== 0) return null
    const content = line.trim()
    if (/[&*!|>{}[\]]/.test(content)) return null
    if (content.startsWith('- ')) {
      const item = unquote(content.slice(2).trim())
      if (item === null) return null
      events.push({ indent, kind: 'item', key: '', value: item })
      continue
    }
    const colon = content.indexOf(':')
    if (colon <= 0) return null
    const key = content.slice(0, colon).trim()
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(key)) return null
    const rest = content.slice(colon + 1).trim()
    if (rest.length === 0) {
      events.push({ indent, kind: 'key', key, value: null })
      continue
    }
    const value = unquote(rest)
    if (value === null) return null
    events.push({ indent, kind: 'key', key, value })
  }
  return events
}

function parseBlock(events: Event[], index: number): { node: Node; index: number } | null {
  if (index >= events.length) return { node: { kind: 'map', map: new Map() }, index }
  const indent = events[index]!.indent
  if (events[index]!.kind === 'item') {
    const list: string[] = []
    let cursor = index
    while (cursor < events.length && events[cursor]!.indent === indent) {
      const event = events[cursor]!
      if (event.kind !== 'item' || event.value === null) return null
      list.push(event.value)
      cursor += 1
    }
    return { node: { kind: 'list', list }, index: cursor }
  }
  const map = new Map<string, Node | string>()
  let cursor = index
  while (cursor < events.length && events[cursor]!.indent === indent) {
    const event = events[cursor]!
    if (event.kind !== 'key') return null
    if (map.has(event.key)) return null
    cursor += 1
    if (event.value !== null) {
      map.set(event.key, event.value)
      continue
    }
    if (cursor >= events.length || events[cursor]!.indent !== indent + 2) return null
    const child = parseBlock(events, cursor)
    if (!child) return null
    map.set(event.key, child.node)
    cursor = child.index
  }
  return { node: { kind: 'map', map }, index: cursor }
}

function envName(value: string): string | null {
  const eq = value.indexOf('=')
  const name = eq === -1 ? value : value.slice(0, eq)
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? name : null
}

function extract(root: Node): ComposeParsed {
  if (root.kind !== 'map') return { ok: false }
  const servicesNode = root.map.get('services')
  if (!servicesNode || typeof servicesNode === 'string' || servicesNode.kind !== 'map' || servicesNode.map.size === 0) {
    return { ok: false }
  }
  const services: string[] = []
  const volumes: string[] = []
  const envNames: string[] = []
  const envFiles: string[] = []
  for (const [name, node] of servicesNode.map) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(name)) return { ok: false }
    if (typeof node === 'string' || node.kind !== 'map') return { ok: false }
    services.push(name)
    const env = node.map.get('environment')
    if (env !== undefined) {
      if (typeof env === 'string') return { ok: false }
      if (env.kind === 'map') {
        for (const key of env.map.keys()) {
          if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) return { ok: false }
          envNames.push(key)
        }
      } else {
        for (const item of env.list) {
          const key = envName(item)
          if (!key) return { ok: false }
          envNames.push(key)
        }
      }
    }
    const vols = node.map.get('volumes')
    if (vols !== undefined) {
      if (typeof vols === 'string' || vols.kind !== 'list') return { ok: false }
      volumes.push(...vols.list)
    }
    const envFile = node.map.get('env_file')
    if (envFile !== undefined) {
      if (typeof envFile === 'string') envFiles.push(envFile)
      else if (envFile.kind === 'list') envFiles.push(...envFile.list)
      else return { ok: false }
    }
  }
  return { ok: true, model: { services, volumes, env_names: envNames, env_files: envFiles } }
}

export function parseCompose(text: string): ComposeParsed {
  const events = eventsOf(text)
  if (!events || events.length === 0 || events[0]!.indent !== 0) return { ok: false }
  const parsed = parseBlock(events, 0)
  if (!parsed || parsed.index !== events.length) return { ok: false }
  return extract(parsed.node)
}
