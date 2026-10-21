import { describe, expect, it, vi } from 'vitest'
import { register as registerApps } from './groups/apps.js'
import { register as registerAudio } from './groups/audio.js'
import { register as registerConnectivity } from './groups/connectivity.js'
import { register as registerDisplay } from './groups/display.js'
import { register as registerPower } from './groups/power.js'
import { register as registerUtilities } from './groups/utilities.js'
import { createNativeOsRegistry, registerNativeOs, type NativeOsServer, type NativeOsTool } from './registry.js'

// Spy on each group's register but keep its real behaviour, so the registry
// is exercised end to end as groups start adding tools.
vi.mock('./groups/audio.js', async (original) => ({
  register: vi.fn((await original<typeof import('./groups/audio.js')>()).register),
}))
vi.mock('./groups/display.js', async (original) => ({
  register: vi.fn((await original<typeof import('./groups/display.js')>()).register),
}))
vi.mock('./groups/connectivity.js', async (original) => ({
  register: vi.fn((await original<typeof import('./groups/connectivity.js')>()).register),
}))
vi.mock('./groups/power.js', async (original) => ({
  register: vi.fn((await original<typeof import('./groups/power.js')>()).register),
}))
vi.mock('./groups/apps.js', async (original) => ({
  register: vi.fn((await original<typeof import('./groups/apps.js')>()).register),
}))
vi.mock('./groups/utilities.js', async (original) => ({
  register: vi.fn((await original<typeof import('./groups/utilities.js')>()).register),
}))

/**
 * Capability id namespaces per group. Ids are `<namespace>.<name>`; a group may
 * own several namespaces (for example power also owns native.diag), but it may
 * not register under another group's.
 */
const groups: { name: string; register: (server: NativeOsServer) => void; namespaces: readonly string[] }[] = [
  { name: 'audio', register: registerAudio, namespaces: ['native.audio.'] },
  { name: 'display', register: registerDisplay, namespaces: ['native.display.'] },
  { name: 'connectivity', register: registerConnectivity, namespaces: ['native.net.', 'native.storage.', 'native.input.'] },
  { name: 'power', register: registerPower, namespaces: ['native.power.', 'native.diag.'] },
  { name: 'apps', register: registerApps, namespaces: ['native.app.', 'native.space.', 'native.window.'] },
  { name: 'utilities', register: registerUtilities, namespaces: ['util.'] },
]

function collect(register: (server: NativeOsServer) => void): NativeOsTool[] {
  const tools: NativeOsTool[] = []
  register({ add: (tool) => void tools.push(tool) })
  return tools
}

describe('T-100 native-os module layout', () => {
  it('invokes every group register function with the registry server', () => {
    for (const group of groups) vi.mocked(group.register).mockClear()
    const server: NativeOsServer = { add: () => undefined }
    registerNativeOs(server)
    for (const group of groups) {
      expect(group.register, group.name).toHaveBeenCalledTimes(1)
      expect(group.register, group.name).toHaveBeenCalledWith(server)
    }
  })

  it('registers each group through createNativeOsRegistry', () => {
    for (const group of groups) vi.mocked(group.register).mockClear()
    createNativeOsRegistry()
    for (const group of groups) expect(group.register, group.name).toHaveBeenCalledTimes(1)
  })

  it('registers every tool id once across all groups', () => {
    const ids = createNativeOsRegistry().tools.map((tool) => tool.id)
    expect(new Set(ids).size).toBe(ids.length)
    const perGroup = groups.flatMap((group) => collect(group.register).map((tool) => tool.id))
    expect(new Set(perGroup).size).toBe(perGroup.length)
    expect([...perGroup].sort()).toEqual([...ids].sort())
  })

  it('keeps every group inside its own capability id namespaces', () => {
    for (const group of groups) {
      for (const tool of collect(group.register)) {
        expect(
          group.namespaces.some((namespace) => tool.id.startsWith(namespace)),
          `${group.name} registered ${tool.id}`,
        ).toBe(true)
      }
    }
  })
})
