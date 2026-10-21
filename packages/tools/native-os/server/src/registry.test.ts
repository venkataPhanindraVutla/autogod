import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { createNativeOsRegistry } from './registry.js'

const groups = ['audio', 'display', 'connectivity', 'power', 'apps', 'utilities']

describe('T-100 native-os module layout', () => {
  it('wires every group and registers T-130 utility capabilities', () => {
    expect(createNativeOsRegistry().tools.map((tool) => tool.id)).toEqual([
      'util.calendar',
      'util.timer',
      'util.clipboard',
      'util.notify',
    ])
    const source = readFileSync(path.join(import.meta.dirname, 'registry.ts'), 'utf8')
    for (const group of groups) {
      expect(source).toContain(`./groups/${group}.js`)
    }
  })
})
