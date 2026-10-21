import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * T-107 static checks over the Swift sources: one runtime-loading layer, no feature flag on the
 * GUI live code, and no Wi-Fi password route through a command line. Nothing is compiled or run.
 */
const sourcesDir = path.resolve(import.meta.dirname, '../../helpers/macos-swift/Sources')
const sources = Object.fromEntries(
  readdirSync(sourcesDir)
    .filter((name) => name.endsWith('.swift'))
    .map((name) => [name, readFileSync(path.join(sourcesDir, name), 'utf8')]),
)
const code = (text: string): string =>
  text
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n')

describe('T-107 runtime consolidation', () => {
  it('dlopen, dlsym and objc_msgSend appear only in Runtime.swift', () => {
    for (const [name, text] of Object.entries(sources)) {
      if (name === 'Runtime.swift') continue
      expect(code(text), name).not.toMatch(/\bdlopen\(|\bdlsym\(|objc_msgSend|objc_getClass|sel_registerName/)
    }
    expect(code(sources['Runtime.swift'] as string)).toMatch(/dlopen\(/)
  })

  it('the ObjC bridge, CoreFoundation loader and AX loader are each defined once', () => {
    const all = Object.values(sources).map(code).join('\n')
    expect(all.match(/final class ObjCBridge\b/g)).toHaveLength(1)
    expect(all.match(/"CFStringCreateWithCString"/g)).toHaveLength(1)
    expect(all.match(/"AXUIElementCopyAttributeValue"/g)).toHaveLength(1)
    expect(all.match(/"CFRelease"/g)).toHaveLength(1)
  })

  it('GUI.swift live code compiles in every build: no conditional compilation flag', () => {
    const gui = sources['GUI.swift'] as string
    expect(gui).not.toMatch(/\bGUI_LIVE\b/)
    expect(gui).not.toMatch(/^\s*#(if|else|endif)/m)
    expect(code(gui)).toContain('AXPress')
    expect(code(sources['Runtime.swift'] as string)).toContain('CGEventCreateMouseEvent')
    expect(code(sources['Runtime.swift'] as string)).toContain('CGWindowListCreateImage')
  })

  it('no source can pass a Wi-Fi password to networksetup', () => {
    for (const [name, text] of Object.entries(sources)) {
      expect(code(text), name).not.toContain('-setairportnetwork')
    }
    expect(code(sources['Connectivity.swift'] as string)).toContain('associateToNetwork:password:error:')
  })

  it('each private API sits in one named function with a risk comment', () => {
    const runtime = sources['Runtime.swift'] as string
    expect(runtime).toMatch(/PRIVATE API: `_AXUIElementGetWindow`[\s\S]*RISK:/)
    expect((sources['Display.swift'] as string).match(/RISK:/g)?.length).toBeGreaterThanOrEqual(3)
    // Private symbols are resolved only in those functions.
    for (const [name, text] of Object.entries(sources)) {
      if (name !== 'Runtime.swift') expect(code(text), name).not.toContain('_AXUIElementGetWindow')
    }
  })
})
