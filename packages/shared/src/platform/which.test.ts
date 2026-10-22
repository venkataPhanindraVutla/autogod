import { describe, expect, it } from 'vitest'
import type { PlatformInfo } from './info.js'
import { executableCandidates, pathExtensions, which } from './which.js'

const win = (env: Record<string, string>): PlatformInfo => ({ os: 'win32', env, homedir: 'C:\\Users\\a', username: 'a' })
const posix: PlatformInfo = { os: 'linux', env: { PATH: '/usr/bin:/bin' }, homedir: '/home/a', username: 'a' }

describe('which (PATHEXT resolution)', () => {
  it('reads PATHEXT, with a default when it is unset', () => {
    expect(pathExtensions(win({ PATHEXT: '.COM;.EXE;.PS1' }))).toEqual(['.com', '.exe', '.ps1'])
    expect(pathExtensions(win({}))).toEqual(['.com', '.exe', '.bat', '.cmd'])
  })

  it('tries every PATHEXT entry in every PATH directory, in order', () => {
    const info = win({ PATH: 'C:\\a;"C:\\b c"', PATHEXT: '.EXE;.CMD' })
    expect(executableCandidates('es', info)).toEqual(['C:\\a\\es.exe', 'C:\\a\\es.cmd', 'C:\\b c\\es.exe', 'C:\\b c\\es.cmd'])
  })

  it('a name that already has an extension is tried as given, and a path is not searched', () => {
    const info = win({ PATH: 'C:\\a', PATHEXT: '.EXE' })
    expect(executableCandidates('es.EXE', info)).toEqual(['C:\\a\\es.EXE'])
    expect(executableCandidates('C:\\tools\\es', info)).toEqual(['C:\\tools\\es.exe'])
  })

  it('returns the first existing candidate', () => {
    const info = win({ PATH: 'C:\\a;C:\\b', PATHEXT: '.EXE;.CMD' })
    const present = new Set(['C:\\b\\winget.exe', 'C:\\a\\winget.cmd'])
    expect(which('winget', info, { isFile: (file) => present.has(file) })).toBe('C:\\a\\winget.cmd')
    expect(which('nothing', info, { isFile: () => false })).toBeUndefined()
  })

  it('Unix does not append an extension', () => {
    expect(executableCandidates('rg', posix)).toEqual(['/usr/bin/rg', '/bin/rg'])
  })
})
