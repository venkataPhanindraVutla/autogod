import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { CONNECTIVITY_HELPER_METHODS } from './groups/connectivity.js'
import { DISPLAY_HELPER_METHODS } from './groups/display.js'
import { POWER_HELPER_METHODS } from './groups/power.js'

/**
 * Static ownership check, deliberately not executed against the helper: calling a method with no
 * fixture could reach the real OS. Each Swift dispatcher is read for the method names it
 * claims, and every method a TypeScript group sends must be claimed by exactly one of them.
 */
const sourcesDir = path.resolve(import.meta.dirname, '../../helpers/macos-swift/Sources')
const groupsDir = path.resolve(import.meta.dirname, 'groups')

const METHOD = /"((?:audio|display|power|net|input|storage|apps|windows|utilities|gui|keychain|vision)\.[a-z_.]+)"/g
const TS_METHOD = /'((?:audio|apps|windows|utilities)\.[a-z_.]+)'/g

function literals(file: string, pattern: RegExp): Set<string> {
  return new Set([...readFileSync(file, 'utf8').matchAll(pattern)].map((match) => match[1] as string))
}

const dispatchers: Record<string, string> = {
  audio: 'Audio.swift',
  display: 'Display.swift',
  power: 'Power.swift',
  connectivity: 'Connectivity.swift',
  apps: 'Apps.swift',
  utilities: 'Utilities.swift',
  gui: 'GUI.swift',
  keychain: 'Keychain.swift',
  vision: 'Vision.swift',
}

const owned = Object.fromEntries(
  Object.entries(dispatchers).map(([group, file]) => [group, literals(path.join(sourcesDir, file), METHOD)]),
)

const called: Record<string, string[]> = {
  // `audio.apps.*` is the Linux and Windows per-app volume (T-405); the Swift helper has no such methods.
  audio: [...literals(path.join(groupsDir, 'audio.ts'), TS_METHOD)].filter((method) => !method.startsWith('audio.apps.')),
  display: [...DISPLAY_HELPER_METHODS],
  power: [...POWER_HELPER_METHODS],
  connectivity: Object.values(CONNECTIVITY_HELPER_METHODS),
  apps: [...literals(path.join(groupsDir, 'apps.ts'), TS_METHOD)],
  utilities: [...literals(path.join(groupsDir, 'utilities.ts'), TS_METHOD)],
  // Read by path: a test may not import another tool package.
  gui: [...literals(path.resolve(import.meta.dirname, '../../../gui-automation/index.ts'), /'(gui\.[a-z_.]+)'/g)],
  // Called by the harness credential broker and the comms gateway SecureStore (T-108).
  keychain: ['keychain.get', 'keychain.set', 'keychain.delete', 'keychain.exists'],
  // Called by the files-media background removal tool (T-300).
  vision: ['vision.background.remove'],
}

describe('T-106 helper dispatch ownership', () => {
  it('every method a TS group calls is owned by exactly one Swift dispatcher', () => {
    for (const [group, methods] of Object.entries(called)) {
      expect(methods.length, `${group} calls no helper methods`).toBeGreaterThan(0)
      for (const method of methods) {
        const owners = Object.entries(owned)
          .filter(([, set]) => set.has(method))
          .map(([name]) => name)
        expect({ method, owners }).toEqual({ method, owners: [group] })
      }
    }
  })

  it('no two Swift dispatchers claim the same method name', () => {
    const seen = new Map<string, string>()
    for (const [group, set] of Object.entries(owned)) {
      for (const method of set) {
        const other = seen.get(method)
        expect(other, `${method} claimed by ${other} and ${group}`).toBeUndefined()
        seen.set(method, group)
      }
    }
  })

  it('Bridge.swift routes to every dispatcher before the unsupported failure', () => {
    const bridge = readFileSync(path.join(sourcesDir, 'Bridge.swift'), 'utf8')
    const tail = bridge.slice(bridge.indexOf('    default:'))
    const unsupported = tail.indexOf('the helper does not implement that method')
    for (const hook of ['audioDispatch(', 'displayDispatch(', 'powerDispatch(', 'connectivityDispatch(', 'appsDispatch(', 'utilitiesDispatch(', 'guiDispatch(', 'keychainDispatch(', 'visionDispatch(']) {
      const at = tail.indexOf(hook)
      expect(at, hook).toBeGreaterThan(-1)
      expect(at, hook).toBeLessThan(unsupported)
    }
  })
})
