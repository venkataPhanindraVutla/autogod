import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createLogger } from '@omnis/shared'
import { openLedger, type Ledger } from '../ledger/ledger.js'
import { createCredentialBroker } from './broker.js'
import { CredentialError } from './errors.js'
import { createKeychainAdapter, type KeychainBackend } from './keychain.js'

/** Not a redact-pattern secret, and not stored under a sensitive key, so the ledger redactor cannot hide a leak. */
const SECRET = 'omnis-secret-value-88421-$&-{{cred:other}}'

const opened: Ledger[] = []
const dirs: string[] = []

afterEach(() => {
  while (opened.length > 0) opened.pop()?.close()
  while (dirs.length > 0) {
    const dir = dirs.pop()
    if (dir) fs.rmSync(dir, { recursive: true, force: true })
  }
})

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnis-credentials-'))
  dirs.push(dir)
  return dir
}

function emitted(error: unknown, lines: readonly string[]): string {
  const body =
    error instanceof Error
      ? { name: error.name, message: error.message, code: (error as { code?: string }).code, stack: error.stack }
      : error
  return `${JSON.stringify(body)}\n${lines.join('\n')}`
}

describe('T-011 credential broker', () => {
  it('Secret never appears in model context or ledger', async () => {
    const lines: string[] = []
    let reads = 0
    const backend: KeychainBackend = {
      async read(name) {
        reads += 1
        if (name === 'github') return SECRET
        return null
      },
    }
    const broker = createCredentialBroker({
      store: createKeychainAdapter(backend),
      log: createLogger((line) => lines.push(line)),
    })
    const template = {
      wifi: '{{cred:github}}',
      nested: { note: 'psk {{cred:github}}' },
      list: ['{{cred:github}}'],
    }
    const model = broker.forModel(template)
    const ledgerArgs = broker.forLedger(template)
    expect(reads).toBe(0)
    expect(broker.reference('github')).toBe('{{cred:github}}')
    expect(model).toEqual(template)
    expect(model).not.toBe(template)
    expect(ledgerArgs).toEqual(template)
    expect(ledgerArgs).not.toBe(template)

    const injected = await broker.inject(template)
    expect(reads).toBe(1)
    expect(injected).toEqual({
      wifi: SECRET,
      nested: { note: `psk ${SECRET}` },
      list: [SECRET],
    })
    expect(template.wifi).toBe('{{cred:github}}')

    const dir = tempDir()
    const dbPath = path.join(dir, 'ledger.sqlite')
    const ledger = openLedger(dbPath)
    opened.push(ledger)
    const record = ledger.append({
      timestamp: '2026-10-20T12:00:00Z',
      node: 'n1',
      tool: 'example.echo',
      args: ledgerArgs,
      result: { projected: true },
      rung: 'T0',
      tier: 0,
      approver: 'auto',
    })
    const exportPath = path.join(dir, 'ledger.json')
    ledger.exportTo(exportPath)
    ledger.close()
    opened.pop()

    const modelBlob = JSON.stringify(model)
    const ledgerBlob = JSON.stringify(record.args) + fs.readFileSync(exportPath, 'utf8')
    const dbBytes = fs.readFileSync(dbPath)
    expect(modelBlob).toContain('{{cred:github}}')
    expect(modelBlob).not.toContain(SECRET)
    expect(ledgerBlob).toContain('{{cred:github}}')
    expect(ledgerBlob).not.toContain(SECRET)
    expect(dbBytes.includes(Buffer.from(SECRET))).toBe(false)
    expect(lines.join('\n')).toContain('{{cred:github}}')
    expect(lines.join('\n')).not.toContain(SECRET)
    expect(emitted(undefined, lines)).not.toContain(SECRET)
  })

  it('missing credential returns a clear error', async () => {
    const lines: string[] = []
    const backend: KeychainBackend = {
      async read(name) {
        if (name === 'github') return SECRET
        return null
      },
    }
    const broker = createCredentialBroker({
      store: createKeychainAdapter(backend),
      log: createLogger((line) => lines.push(line)),
    })
    let caught: unknown
    try {
      await broker.inject({ wifi: '{{cred:github}}', extra: '{{cred:missing}}' })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(CredentialError)
    const error = caught as CredentialError
    expect(error.code).toBe('E_DENIED')
    expect(error.message).toBe('missing credential {{cred:missing}}')
    expect(error.cause).toBeUndefined()
    const blob = emitted(error, lines)
    expect(blob).toContain('{{cred:missing}}')
    expect(blob).toContain('E_DENIED')
    expect(blob).not.toContain(SECRET)
  })

  it('credential store failure returns E_UNSUPPORTED without the secret', async () => {
    const lines: string[] = []
    const backend: KeychainBackend = {
      async read() {
        throw new Error(SECRET)
      },
    }
    const broker = createCredentialBroker({
      store: createKeychainAdapter(backend),
      log: createLogger((line) => lines.push(line)),
    })
    let caught: unknown
    try {
      await broker.inject({ wifi: '{{cred:github}}' })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(CredentialError)
    const error = caught as CredentialError
    expect(error.code).toBe('E_UNSUPPORTED')
    expect(error.message).toBe('credential store failed for {{cred:github}}')
    expect(error.cause).toBeUndefined()
    expect(emitted(error, lines)).not.toContain(SECRET)
  })

  it('non-string keychain value returns E_UNSUPPORTED without the secret', async () => {
    const lines: string[] = []
    const backend: KeychainBackend = {
      async read() {
        return { leak: SECRET } as unknown as string
      },
    }
    const broker = createCredentialBroker({
      store: createKeychainAdapter(backend),
      log: createLogger((line) => lines.push(line)),
    })
    await expect(broker.inject({ wifi: '{{cred:github}}' })).rejects.toMatchObject({
      code: 'E_UNSUPPORTED',
      message: 'credential store failed for {{cred:github}}',
    })
    expect(lines.join('\n')).not.toContain(SECRET)
  })

  it('aborted injection returns E_TIMEOUT without the secret', async () => {
    const lines: string[] = []
    let reads = 0
    const backend: KeychainBackend = {
      async read() {
        reads += 1
        return SECRET
      },
    }
    const broker = createCredentialBroker({
      store: createKeychainAdapter(backend),
      log: createLogger((line) => lines.push(line)),
    })
    const signal = AbortSignal.abort()
    await expect(broker.inject({ wifi: '{{cred:github}}' }, { signal })).rejects.toMatchObject({
      code: 'E_TIMEOUT',
      message: 'aborted before credential injection',
    })
    expect(reads).toBe(0)
    expect(lines.join('\n')).not.toContain(SECRET)
  })

  it('malformed credential reference returns E_DENIED without the secret', async () => {
    const lines: string[] = []
    let reads = 0
    const backend: KeychainBackend = {
      async read() {
        reads += 1
        return SECRET
      },
    }
    const broker = createCredentialBroker({
      store: createKeychainAdapter(backend),
      log: createLogger((line) => lines.push(line)),
    })
    const template = { wifi: `{{cred:${SECRET} }}` }
    expect(() => broker.forModel(template)).toThrow(CredentialError)
    expect(() => broker.forLedger(template)).toThrow(CredentialError)
    try {
      broker.forModel(template)
    } catch (error) {
      expect(error).toMatchObject({ code: 'E_DENIED', message: 'malformed credential reference' })
      expect(emitted(error, lines)).not.toContain(SECRET)
    }
    await expect(broker.inject(template)).rejects.toMatchObject({
      code: 'E_DENIED',
      message: 'malformed credential reference',
    })
    expect(() => broker.reference(`bad ${SECRET}`)).toThrow(CredentialError)
    try {
      broker.reference(`bad ${SECRET}`)
    } catch (error) {
      expect(error).toMatchObject({
        code: 'E_DENIED',
        message: 'credential name is not a {{cred:name}} token',
      })
      expect(emitted(error, lines)).not.toContain(SECRET)
    }
    expect(reads).toBe(0)
    expect(emitted(undefined, lines)).not.toContain(SECRET)
    expect(lines.join('\n')).not.toContain(SECRET)
  })

  it('keychain adapter rejects a name that is not a token', async () => {
    let reads = 0
    const adapter = createKeychainAdapter({
      async read() {
        reads += 1
        throw new Error(SECRET)
      },
    })
    await expect(adapter.get(`nope ${SECRET}`)).rejects.toMatchObject({
      code: 'E_DENIED',
      message: 'credential name is not a {{cred:name}} token',
    })
    expect(reads).toBe(0)
  })
})
