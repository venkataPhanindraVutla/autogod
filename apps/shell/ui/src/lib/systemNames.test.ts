import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it } from 'vitest'
import { detectOs, systemNames } from './systemNames'
import { stateLabels } from '../onboarding/permissions'
import { DiagnosticsPanel } from '../panels/DiagnosticsPanel'

afterEach(() => {
  delete (globalThis as { window?: unknown }).window
})

describe('systemNames', () => {
  it('names the secret store and the machine per OS', () => {
    expect(systemNames('darwin')).toMatchObject({ keychain: 'Keychain', osName: 'macOS', thisDevice: 'this Mac', yourDevice: 'your Mac' })
    expect(systemNames('win32')).toMatchObject({ keychain: 'Credential Manager', osName: 'Windows', thisDevice: 'this PC', yourDevice: 'your PC' })
    expect(systemNames('linux')).toMatchObject({ keychain: 'Secret Service', osName: 'Linux', thisDevice: 'this computer', yourDevice: 'your computer' })
  })

  it('detects the OS from a navigator and defaults to macOS without one', () => {
    expect(detectOs({ platform: 'Win32', userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Edg/130' })).toBe('win32')
    expect(detectOs({ userAgentData: { platform: 'Windows' } })).toBe('win32')
    expect(detectOs({ platform: 'MacIntel', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' })).toBe('darwin')
    expect(detectOs({ platform: 'Linux x86_64', userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit' })).toBe('linux')
    expect(detectOs({})).toBe('darwin')
    expect(detectOs(undefined)).toBe('darwin')
  })

  it('UI strings that name the machine follow it', () => {
    const view = { enabled: false, events: 0 } as unknown as Parameters<typeof DiagnosticsPanel>[0]['view']
    const html = (os: Parameters<typeof systemNames>[0]) => renderToStaticMarkup(createElement(DiagnosticsPanel, { view, names: systemNames(os) }))
    expect(html('darwin')).toContain('on this Mac for 30 days')
    expect(html('win32')).toContain('on this PC for 30 days')
    expect(html('linux')).toContain('on this computer for 30 days')
    expect(stateLabels(systemNames('win32')).restricted).toBe('Restricted by your PC')
    expect(stateLabels(systemNames('darwin')).restricted).toBe('Restricted by your Mac')
  })

  it('reads the webview navigator by default, so a Windows webview says Credential Manager and this PC', () => {
    expect(systemNames().keychain).toBe('Keychain')
    ;(globalThis as { window?: unknown }).window = { navigator: { platform: 'Win32', userAgent: 'Mozilla/5.0 (Windows NT 10.0) Edg/130' } }
    expect(systemNames()).toMatchObject({ keychain: 'Credential Manager', thisDevice: 'this PC' })
    ;(globalThis as { window?: unknown }).window = { navigator: { platform: 'Linux x86_64', userAgent: 'Mozilla/5.0 (X11; Linux x86_64)' } }
    expect(systemNames()).toMatchObject({ keychain: 'Secret Service', thisDevice: 'this computer' })
  })
})
