import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { createHelperCall } from './helper-call.js'

const dir = mkdtempSync(path.join(tmpdir(), 'omnis-helper-call-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

/** A stand-in helper that reads the request line and answers with `result`. */
function helper(name: string, result: unknown): string {
  const file = path.join(dir, name)
  writeFileSync(file, `#!/bin/sh\nread line\nprintf '%s\\n' '${JSON.stringify({ id: 'proc', result })}'\n`)
  chmodSync(file, 0o755)
  return file
}

describe.skipIf(process.platform === 'win32')('createHelperCall', () => {
  it('keeps E_DENIED, E_TIMEOUT and E_PARTIAL, with the survivors of a partial kill', async () => {
    const after = { signalled: [10, 11], remaining: [11] }
    const partial = await createHelperCall(helper('partial', { ok: false, after, error: { code: 'E_PARTIAL', explanation: 'some processes are still running' } }))('proc.kill_tree', { pid: '10' }, undefined)
    expect(partial).toEqual({ ok: false, failure: { code: 'E_PARTIAL', explanation: 'some processes are still running', after } })
    for (const code of ['E_DENIED', 'E_TIMEOUT'] as const) {
      const reply = await createHelperCall(helper(code, { ok: false, error: { code, explanation: 'no' } }))('proc.list', {}, undefined)
      expect(reply).toEqual({ ok: false, failure: { code, explanation: 'no' } })
    }
  })

  it('reports any other helper code as unsupported, and passes a success through', async () => {
    const other = await createHelperCall(helper('other', { ok: false, error: { code: 'E_CONFLICT', explanation: 'busy' } }))('proc.list', {}, undefined)
    expect(other).toEqual({ ok: false, failure: { code: 'E_UNSUPPORTED', explanation: 'busy' } })
    const ok = await createHelperCall(helper('ok', { ok: true, after: { rows: [] } }))('proc.list', {}, undefined)
    expect(ok).toEqual({ ok: true, after: { rows: [] } })
  })
})
