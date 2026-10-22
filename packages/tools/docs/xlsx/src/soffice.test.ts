import { describe, expect, it } from 'vitest'
import type { PlatformInfo } from '@omnis/shared/platform'
import { sofficeCandidates, userInstallationArg } from './soffice.js'

describe('soffice profile URI', () => {
  it('is a file URL built by pathToFileURL: three slashes, spaces and symbols escaped', () => {
    expect(userInstallationArg('/tmp/omnis/lo-profile')).toBe('-env:UserInstallation=file:///tmp/omnis/lo-profile')
    expect(userInstallationArg('/home/a b/lo#profile')).toBe('-env:UserInstallation=file:///home/a%20b/lo%23profile')
  })
})

describe('soffice profile URI on Windows', () => {
  it('builds a drive-letter file URL with escaped spaces', () => {
    expect(userInstallationArg('C:\\Users\\a b\\AppData\\Local\\Omnis\\lo-profile', true)).toBe(
      '-env:UserInstallation=file:///C:/Users/a%20b/AppData/Local/Omnis/lo-profile',
    )
  })
})

describe('soffice discovery', () => {
  const win: PlatformInfo = {
    os: 'win32',
    env: { ProgramFiles: 'C:\\Program Files', 'ProgramFiles(x86)': 'C:\\Program Files (x86)' },
    homedir: 'C:\\Users\\me',
    username: 'me',
  }

  it('finds %ProgramFiles%\\LibreOffice\\program\\soffice.exe after the PATH names', async () => {
    const found = 'C:\\Program Files\\LibreOffice\\program\\soffice.exe'
    expect(await sofficeCandidates(win, async (file) => file === found)).toEqual(['soffice', 'libreoffice', found])
    expect(await sofficeCandidates(win, async () => false)).toEqual(['soffice', 'libreoffice'])
  })

  it('uses the macOS app bundle only on macOS and nothing extra on Linux', async () => {
    const mac: PlatformInfo = { os: 'darwin', env: {}, homedir: '/h', username: 'u' }
    expect(await sofficeCandidates(mac, async () => true)).toEqual(['soffice', 'libreoffice', '/Applications/LibreOffice.app/Contents/MacOS/soffice'])
    expect(await sofficeCandidates({ ...mac, os: 'linux' }, async () => true)).toEqual(['soffice', 'libreoffice'])
    expect(await sofficeCandidates(win, async () => true)).not.toContain('/Applications/LibreOffice.app/Contents/MacOS/soffice')
  })
})
