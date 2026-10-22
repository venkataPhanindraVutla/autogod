import { describe, expect, it } from 'vitest'
import type { PlatformInfo } from '@omnis/shared/platform'
import { resolveChromiumPath } from './chromium-path.js'

const win = (env: Record<string, string>): PlatformInfo => ({ os: 'win32', env, homedir: 'C:\\Users\\me', username: 'me' })

describe('Chromium executable', () => {
  const edge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
  const chrome = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
  const env = { 'ProgramFiles(x86)': 'C:\\Program Files (x86)', ProgramFiles: 'C:\\Program Files', LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local' }

  it('OMNIS_CHROMIUM_PATH always wins, on every OS', () => {
    expect(resolveChromiumPath(win({ ...env, OMNIS_CHROMIUM_PATH: 'D:\\b\\chrome.exe' }), () => true)).toBe('D:\\b\\chrome.exe')
    expect(resolveChromiumPath({ os: 'linux', env: { OMNIS_CHROMIUM_PATH: '/opt/chromium' }, homedir: '/h', username: 'u' })).toBe('/opt/chromium')
  })

  it('on Windows prefers an installed Edge, then Chrome, and is empty when neither exists', () => {
    expect(resolveChromiumPath(win(env), (f) => f === edge || f === chrome)).toBe(edge)
    expect(resolveChromiumPath(win(env), (f) => f === chrome)).toBe(chrome)
    expect(resolveChromiumPath(win(env), (f) => f === 'C:\\Users\\me\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe')).toBe(
      'C:\\Users\\me\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe',
    )
    expect(resolveChromiumPath(win(env), () => false)).toBe('')
  })

  it('macOS and Linux guess nothing', () => {
    expect(resolveChromiumPath({ os: 'darwin', env: {}, homedir: '/h', username: 'u' }, () => true)).toBe('')
    expect(resolveChromiumPath({ os: 'linux', env: {}, homedir: '/h', username: 'u' }, () => true)).toBe('')
  })
})
