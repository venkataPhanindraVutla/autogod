import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { createNativeOsRegistry } from './registry.js'

const groups = ['audio', 'display', 'connectivity', 'power', 'apps', 'utilities']

describe('T-100 native-os module layout', () => {
  it('wires every group', () => {
    const source = readFileSync(path.join(import.meta.dirname, 'registry.ts'), 'utf8')
    for (const group of groups) {
      expect(source).toContain(`./groups/${group}.js`)
    }
    // T-105 fills apps. The other group modules still register nothing.
    expect(createNativeOsRegistry().tools.map((tool) => tool.id).sort()).toEqual([
      'native.app.kill',
      'native.app.launch_quit',
      'native.space.create',
      'native.space.delete',
      'native.space.label',
      'native.space.list',
      'native.space.move_window',
      'native.space.switch',
      'native.window.focus',
      'native.window.tile',
    ])
  })
})
