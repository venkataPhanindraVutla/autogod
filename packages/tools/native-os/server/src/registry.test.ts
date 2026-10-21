import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { createNativeOsRegistry } from './registry.js'

const groups = ['audio', 'display', 'connectivity', 'power', 'apps', 'utilities']

describe('T-100 native-os module layout', () => {
  it('wires every group and registers audio capabilities', () => {
    expect(createNativeOsRegistry().tools.map((tool) => tool.id)).toEqual([
      'native.audio.set_volume',
      'native.audio.app_volume',
      'native.audio.set_route',
      'native.audio.set_input_gain',
    ])
    const source = readFileSync(path.join(import.meta.dirname, 'registry.ts'), 'utf8')
    for (const group of groups) {
      expect(source).toContain(`./groups/${group}.js`)
    }
  })
})
