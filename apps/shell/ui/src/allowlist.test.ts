import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { IPC_METHODS } from '@omnis/harness/ipc'

const file = path.resolve(import.meta.dirname, '../../src-tauri/allowed-methods.json')
// T-301 moved the voice methods into IPC_METHODS, so nothing is added by hand any more.
const EXTRA: string[] = []
const derived = { ipc_methods: Object.keys(IPC_METHODS), extra: EXTRA }

describe('T-305 Rust allowlist source', () => {
  it('allowed-methods.json is derived from IPC_METHODS (Rust test compares its list to this file)', () => {
    // Regenerate with: OMNIS_WRITE_ALLOWLIST=1 pnpm vitest run apps/shell
    if (process.env.OMNIS_WRITE_ALLOWLIST === '1') writeFileSync(file, `${JSON.stringify(derived, null, 2)}\n`)
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(derived)
  })
})
