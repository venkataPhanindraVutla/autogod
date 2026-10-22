import { describe, expect, it } from 'vitest'
import { userInstallationArg } from './soffice.js'

describe('soffice profile URI', () => {
  it('is a file URL built by pathToFileURL: three slashes, spaces and symbols escaped', () => {
    expect(userInstallationArg('/tmp/omnis/lo-profile')).toBe('-env:UserInstallation=file:///tmp/omnis/lo-profile')
    expect(userInstallationArg('/home/a b/lo#profile')).toBe('-env:UserInstallation=file:///home/a%20b/lo%23profile')
  })
})
