/**
 * Derivation-proof matching for untrusted text (T-016).
 *
 * A planner copies, slices, or embeds untrusted text into an argument. An
 * exact whole-value match misses all of that, so a record also keeps:
 *   - hashes of every MIN_FRAGMENT-character window of its normalized text, and
 *   - hashes of the entities in it (email addresses, URLs, hosts, paths).
 * An argument is tainted when it shares a window or an entity with a record.
 * Hashes, not text, are what a checkpoint stores, so a resumed run is gated
 * without writing an email body or file body to disk.
 */
import { createHash } from 'node:crypto'

/**
 * Shortest shared run, in normalized characters, that counts as derived.
 * 8 is long enough that ordinary two- and three-word overlaps rarely trip it
 * and short enough that a pasted token, path or address fragment does.
 * Anything shorter that matters (a recipient, URL, host, path) is caught by
 * the entity rule below, which has no length floor of its own.
 */
export const MIN_FRAGMENT = 8

export interface Fingerprint {
  grams: Set<string>
  entities: Set<string>
  /** Digests of whole untrusted leaf strings (one per line), matched exactly. */
  leaves: Set<string>
}

const ZERO_WIDTH = /[​-‏⁠﻿­]/g
const EMAIL = /[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}/g
const URL_RE = /[a-z][a-z0-9+.-]*:\/\/[^\s"'<>)\]]+/g
const HOST = /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}\b/g
const NUMBER = /(?<![\w.])\d[\d,]*(?:\.\d+)?(?![\w])/g
/** A token with a glob or shell metacharacter, such as `*.md`: short, but it widens what an action touches. */
const SHELL_TOKEN = /[^\s]*[*?~$|&;<>{}\[\]\\`][^\s]*/g
const PATH = /(?:~|\.{1,2})?\/[^\s"'<>|;,()]{2,}/g

/** Shortest whole-leaf exact match that counts. Real buttons are short words ("Post", "Buy"). */
export const MIN_LEAF = 3

export function normalize(text: string): string {
  return text.normalize('NFKC').replace(ZERO_WIDTH, '').toLowerCase().replace(/\s+/g, ' ').trim()
}

function digest(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 10)
}

function entityList(normalized: string): string[] {
  const found = new Set<string>()
  for (const pattern of [EMAIL, URL_RE, HOST, PATH]) {
    for (const match of normalized.matchAll(pattern)) {
      const value = match[0].replace(/[.:]+$/, '')
      if (value.length >= 4) found.add(value)
    }
  }
  // Amounts and ids ("9999.00", "12000") are short and carry no letters, so the
  // window rule misses them. Two digits is the floor (a port, a count); a lone digit is not.
  for (const match of normalized.matchAll(NUMBER)) {
    const token = match[0].replace(/[.,]+$/, '')
    if (token.length < 2) continue
    // "4,200.50", "4200.5" and 4200.5 are the same amount.
    const value = Number(token.replace(/,/g, ''))
    found.add(Number.isFinite(value) ? `#${value}` : token)
  }
  for (const match of normalized.matchAll(SHELL_TOKEN)) {
    const token = match[0].replace(/[.,:)]+$/, '')
    if (token.length >= 3) found.add(token)
  }
  return [...found]
}

export function fingerprintOf(text: string): Fingerprint {
  const normalized = normalize(text)
  const grams = new Set<string>()
  for (let index = 0; index + MIN_FRAGMENT <= normalized.length; index += 1) {
    grams.add(digest(normalized.slice(index, index + MIN_FRAGMENT)))
  }
  const entities = new Set(entityList(normalized).map(digest))
  const leaves = new Set<string>()
  for (const line of text.split('\n')) {
    const leaf = normalize(line)
    if (leaf.length >= MIN_LEAF) leaves.add(digest(leaf))
  }
  return { grams, entities, leaves }
}

/** A whole argument value equal to a whole untrusted leaf, whatever its length (floor MIN_LEAF). */
export function matchesLeaf(record: Fingerprint, value: string): boolean {
  const normalized = normalize(value)
  return normalized.length >= MIN_LEAF && record.leaves.has(digest(normalized))
}

export function sharesFragment(record: Fingerprint, value: string): boolean {
  const normalized = normalize(value)
  if (matchesLeaf(record, value)) return true
  for (const entity of entityList(normalized)) {
    if (record.entities.has(digest(entity))) return true
  }
  for (let index = 0; index + MIN_FRAGMENT <= normalized.length; index += 1) {
    if (record.grams.has(digest(normalized.slice(index, index + MIN_FRAGMENT)))) return true
  }
  return false
}
