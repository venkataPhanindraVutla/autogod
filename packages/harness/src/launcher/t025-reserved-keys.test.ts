/**
 * T-025 acceptance: no tool reads a reserved key from its arguments. Every enabled and disabled server in the real
 * manifest is started (listing only; the helper and Chromium paths are fake, so no call can reach the OS) and every
 * published input schema is searched, at any depth, for a key the harness supplies through the grant.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { RESERVED_ARG_KEYS } from '@omnis/capability-spec'
import { afterAll, describe, expect, it } from 'vitest'
import { startAllServers } from './testing/all-servers.js'

const temp = mkdtempSync(path.join(tmpdir(), 'omnis-t025-'))
afterAll(() => rmSync(temp, { recursive: true, force: true }))

/** Every property name declared anywhere in a JSON schema, with the path to it. */
function propertyNames(schema: unknown, at = ''): Array<{ name: string; at: string }> {
  if (Array.isArray(schema)) return schema.flatMap((item, index) => propertyNames(item, `${at}[${index}]`))
  if (typeof schema !== 'object' || schema === null) return []
  const out: Array<{ name: string; at: string }> = []
  for (const [key, value] of Object.entries(schema)) {
    if (key === 'properties' && typeof value === 'object' && value !== null) {
      for (const [name, inner] of Object.entries(value)) {
        out.push({ name, at: `${at}.${name}` })
        out.push(...propertyNames(inner, `${at}.${name}`))
      }
    } else {
      out.push(...propertyNames(value, `${at}.${key}`))
    }
  }
  return out
}

describe('T-025 no published tool schema takes a reserved key', () => {
  it('every capability of every server publishes a schema free of grant, policy, roots, bin and the rest', async () => {
    const launcher = await startAllServers(temp)
    try {
      const contracts = launcher.contracts()
      expect(contracts.length).toBeGreaterThan(80)
      const reserved = new Set<string>(RESERVED_ARG_KEYS)
      const offenders = contracts.flatMap((item) =>
        propertyNames(item.inputSchema)
          .filter((property) => reserved.has(property.name))
          .map((property) => `${item.capability.id}${property.at}`),
      )
      expect(offenders).toEqual([])
    } finally {
      await launcher.stop()
    }
  }, 180_000)
})
