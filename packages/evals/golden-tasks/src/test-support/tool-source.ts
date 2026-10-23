/**
 * Reads tool source as text so golden tasks can be checked against the code
 * without importing the tool packages (layer rule). Used by tests only.
 */
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import type { GoldenTask } from '../schema.js'

export const TOOLS_ROOT = path.join(import.meta.dirname, '../../../../tools')

// `testing/` holds fakes and fixtures (for example a confirmed grant at tier 3), not capability definitions.
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'testing'])
const TEST_FILE = /\.(test|spec)\.[cm]?tsx?$/

/** Non-test TypeScript under `root`, keyed by path. */
export function loadToolSource(root: string = TOOLS_ROOT): Map<string, string> {
  const files = new Map<string, string>()
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(full)
      } else if (/\.tsx?$/.test(entry.name) && !entry.name.endsWith('.d.ts') && !TEST_FILE.test(entry.name)) {
        files.set(full, readFileSync(full, 'utf8'))
      }
    }
  }
  walk(root)
  return files
}

export interface ToolLookup {
  /** The id appears as a string literal in non-test tool source. */
  found: boolean
  /** Every tier declared next to the id: `id: 'x', tier: N` or a helper call `cap('x', N, ...)`. */
  tiers: number[]
}

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Longest span, in characters, between a definition's `id:` and its `tier:`. */
const DEFINITION_SPAN = 700

const TIER_VALUE = /\btier:\s*(?:([0-3])\b|([A-Z][A-Z0-9_]*)\b)/g

/** A `tier:` value, either a digit or an upper-case constant declared as `const NAME = N`. */
function tierValues(text: string, within: string): number[] {
  const values: number[] = []
  for (const match of within.matchAll(TIER_VALUE)) {
    if (match[1] !== undefined) {
      values.push(Number(match[1]))
      continue
    }
    const constant = new RegExp(`\\bconst\\s+${match[2]}\\s*=\\s*([0-3])\\b`).exec(text)
    if (constant?.[1] !== undefined) values.push(Number(constant[1]))
  }
  return values
}

/**
 * Tiers declared for `id` in tool source. Per file, in order of preference:
 * 1. `tier:` after `id: 'x'` in the same object literal,
 * 2. a helper call such as `cap('x', N, ...)`,
 * 3. a local factory called with the id as its first argument, whose body fixes the tier,
 * 4. the one tier the file declares, when the id is registered through a shared helper.
 * A bare mention (a log line, a lookup key) alone does not count as a definition.
 */
export function lookupCapability(sources: ReadonlyMap<string, string>, id: string): ToolLookup {
  const quoted = `['"\`]${escape(id)}['"\`]`
  const literal = new RegExp(quoted)
  const object = new RegExp(`\\bid:\\s*${quoted}`, 'g')
  const helper = new RegExp(`\\(\\s*${quoted}\\s*,\\s*([0-3])\\s*,`, 'g')
  let found = false
  const tiers: number[] = []
  for (const text of sources.values()) {
    if (!literal.test(text)) continue
    found = true
    const here: number[] = []
    for (const match of text.matchAll(helper)) here.push(Number(match[1]))
    for (const match of text.matchAll(object)) {
      const rest = text.slice(match.index + match[0].length)
      const next = rest.search(/\bid:\s*['"`]/)
      const span = rest.slice(0, next === -1 ? DEFINITION_SPAN : Math.min(next, DEFINITION_SPAN))
      here.push(...tierValues(text, span).slice(0, 1))
    }
    if (here.length === 0) {
      // 3. a local factory called with the id first, whose body fixes the tier: `const editSpec = (id, ...) => publish({ id, tier: 1, ... })`
      const call = new RegExp(`\\b([A-Za-z_]\\w*)\\(\\s*${quoted}`, 'g')
      for (const match of text.matchAll(call)) {
        const body = new RegExp(`(?:const|function)\\s+${match[1]}\\b[\\s\\S]{0,400}?\\btier:\\s*([0-3])\\b`).exec(text)
        if (body?.[1] !== undefined) here.push(Number(body[1]))
      }
    }
    if (here.length === 0) {
      const fileTiers = new Set(tierValues(text, text))
      if (fileTiers.size === 1) here.push(...fileTiers)
    }
    tiers.push(...here)
  }
  return { found, tiers }
}

/** Capability ids in a golden task that no tool source declares. */
export function missingCapabilities(task: GoldenTask, sources: ReadonlyMap<string, string>): string[] {
  return task.graph.nodes
    .map((node) => node.capability.id)
    .filter((id) => !lookupCapability(sources, id).found)
}
