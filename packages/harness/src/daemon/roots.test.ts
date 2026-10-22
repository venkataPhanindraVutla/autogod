import { describe, expect, it } from 'vitest'
import { parseRoots } from './roots.js'

describe('T-403 OMNIS_ROOTS', () => {
  it('reads a JSON array, including Windows paths with colons and backslashes', () => {
    expect(parseRoots('["/a","/b c"]')).toEqual(['/a', '/b c'])
    expect(parseRoots(JSON.stringify(['C:\\Users\\Ana\\Documents', '\\\\srv\\share']))).toEqual(['C:\\Users\\Ana\\Documents', '\\\\srv\\share'])
    expect(parseRoots(undefined)).toEqual([])
    expect(parseRoots('')).toEqual([])
  })

  it('rejects anything that is not a JSON array of strings', () => {
    expect(() => parseRoots('/a:/b')).toThrow(/JSON array/)
    expect(() => parseRoots('{"a":1}')).toThrow(/JSON array/)
    expect(() => parseRoots('"/a"')).toThrow(/JSON array/)
    expect(() => parseRoots('[1]')).toThrow(/JSON array/)
  })
})
