import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { createNativeOsRegistry } from './registry.js'

const groups = ['audio', 'display', 'connectivity', 'power', 'apps', 'utilities']

describe('T-100 native-os module layout', () => {
  it('wires every group and registers connectivity capabilities', () => {
    expect(createNativeOsRegistry().tools.map((tool) => tool.id).sort()).toEqual([
      'native.input.tune',
      'native.net.airplane',
      'native.net.bluetooth',
      'native.net.hotspot',
      'native.net.wifi',
      'native.storage.eject',
    ])
    const source = readFileSync(path.join(import.meta.dirname, 'registry.ts'), 'utf8')
    for (const group of groups) {
      expect(source).toContain(`./groups/${group}.js`)
    }
  })
})
