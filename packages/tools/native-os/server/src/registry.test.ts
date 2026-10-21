import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { createNativeOsRegistry } from './registry.js'

const groups = ['audio', 'display', 'connectivity', 'power', 'apps', 'utilities']

describe('T-100 native-os module layout', () => {
  it('wires every group and registers power capabilities', () => {
    expect(createNativeOsRegistry().tools.map((tool) => tool.id).sort()).toEqual([
      'native.diag.resources',
      'native.power.battery',
      'native.power.profile',
      'native.power.transition',
    ])
    const source = readFileSync(path.join(import.meta.dirname, 'registry.ts'), 'utf8')
    for (const group of groups) {
      expect(source).toContain(`./groups/${group}.js`)
    }
  })
})
