/**
 * The canonical read-back (T-020). A voice approval of tier 2 is accepted only
 * when the caller sends back exactly this string, so the user heard the
 * recipients, paths, urls and amounts they are approving.
 *
 * Built from the node's capability id and arguments only, in a fixed order:
 * categories recipients, paths, urls, amounts, other; values inside a category
 * deduplicated and sorted by code unit. Nothing else (no persona, no model
 * text, no time) can change it, so the same graph always reads back the same.
 */
import { redact } from '@omnis/shared'
import { CAPS } from '../ipc/index.js'

const RECIPIENT_KEYS = ['to', 'cc', 'bcc', 'recipient', 'recipients', 'email', 'attendees']
const PATH_KEYS = ['path', 'paths', 'file', 'files', 'target', 'targets', 'source', 'dest', 'destination']
const URL_KEYS = ['url', 'urls', 'page_url', 'link']
const AMOUNT_KEYS = ['amount', 'total', 'price', 'cost', 'quantity']
const OTHER_KEYS = ['command', 'branch', 'resource', 'profile']

function scalars(value: unknown, out: string[]): void {
  if (typeof value === 'string') {
    if (value.length > 0) out.push(value)
  } else if (typeof value === 'number' && Number.isFinite(value)) {
    out.push(String(value))
  } else if (Array.isArray(value)) {
    for (const item of value) scalars(item, out)
  }
}

function lookup(args: Record<string, unknown>, keys: readonly string[]): string[] {
  const out: string[] = []
  for (const [key, value] of Object.entries(args)) {
    if (keys.includes(key.toLowerCase())) scalars(value, out)
  }
  return out
}

function canonicalList(values: readonly string[]): string[] {
  const capped = values.map((value) => (value.length > CAPS.target ? value.slice(0, CAPS.target) : value))
  return [...new Set(capped)].sort()
}

function amounts(args: Record<string, unknown>): string[] {
  const currency = lookup(args, ['currency'])[0]
  const values = lookup(args, AMOUNT_KEYS)
  return canonicalList(currency === undefined ? values : values.map((value) => `${value} ${currency}`))
}

export function buildReadback(node: { capabilityId: string; args: Record<string, unknown> }): string {
  const parts = [node.capabilityId]
  const categories: Array<[string, string[]]> = [
    ['recipients', canonicalList(lookup(node.args, RECIPIENT_KEYS))],
    ['paths', canonicalList(lookup(node.args, PATH_KEYS))],
    ['urls', canonicalList(lookup(node.args, URL_KEYS))],
    ['amounts', amounts(node.args)],
    ['other', canonicalList(lookup(node.args, OTHER_KEYS))],
  ]
  for (const [label, values] of categories) {
    if (values.length > 0) parts.push(`${label}: ${values.join(', ')}`)
  }
  const text = parts.join(' | ')
  const safe = redact(text)
  const result = typeof safe === 'string' ? safe : node.capabilityId
  return result.length > CAPS.readback ? result.slice(0, CAPS.readback) : result
}

/** Several nodes: each node's read-back in ascending node-id order, one per line. */
export function joinReadbacks(entries: ReadonlyArray<{ nodeId: string; readback: string }>): string {
  return [...entries]
    .sort((a, b) => (a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0))
    .map((entry) => entry.readback)
    .join('\n')
}
