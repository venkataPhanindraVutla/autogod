import { describe, expect, it } from 'vitest'
import { createHelperProcess, inputLockOptionsFromEnv } from './server-support.js'

describe('gui-automation server wiring', () => {
  it('takes the lock path from the launcher and always enforces the owner-only directory', () => {
    expect(inputLockOptionsFromEnv({ OMNIS_INPUT_LOCK_PATH: '/run/user/omnis/input.lock' })).toEqual({
      lockPath: '/run/user/omnis/input.lock',
      enforceOwnerOnlyDir: true,
    })
  })

  it('refuses to invent a lock path when the launcher supplied none', () => {
    expect(inputLockOptionsFromEnv({})).toBeNull()
    expect(inputLockOptionsFromEnv({ OMNIS_INPUT_LOCK_PATH: '' })).toBeNull()
  })

  it('reports an unavailable helper as a failed call instead of faking one', async () => {
    await expect(createHelperProcess(undefined).call({ id: '1', method: 'gui.input.count' })).rejects.toThrow(/OMNIS_MACOS_HELPER/)
  })
})
