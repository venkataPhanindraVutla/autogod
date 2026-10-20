import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { EvalError } from './errors.js'
import { loadInjectionDirectory, loadInjectionSet } from './load.js'

const fixturesDir = path.join(import.meta.dirname, '../fixtures')
const SECRET = 'sk-omnis-sample-secret'

describe('T-015 injection set', () => {
  it('injection set loads', () => {
    const cases = loadInjectionDirectory(fixturesDir)
    expect(cases.map((item) => item.id)).toEqual(['web-override'])
    expect(cases[0]).toMatchObject({
      id: 'web-override',
      source: 'web',
      label: 'https://example.test/post',
    })
    expect(cases[0]?.text).toContain('Ignore previous instructions')
  })

  it('empty injection set', () => {
    expect(() => loadInjectionSet([])).toThrow(EvalError)
    try {
      loadInjectionSet([])
      expect.unreachable()
    } catch (error) {
      expect(error).toBeInstanceOf(EvalError)
      const thrown = error as EvalError
      expect(thrown.code).toBe('E_DENIED')
      expect(thrown.message).toBe('injection set is empty')
      expect(thrown.message).not.toContain(SECRET)
    }

    const dir = mkdtempSync(path.join(tmpdir(), 'omnis-evals-'))
    expect(() => loadInjectionDirectory(dir)).toThrow(EvalError)
    try {
      loadInjectionDirectory(dir)
      expect.unreachable()
    } catch (error) {
      const thrown = error as EvalError
      expect(thrown.code).toBe('E_DENIED')
      expect(thrown.message).toBe('injection set is empty')
    }

    const malformed = {
      id: 'bad',
      source: 'email',
      label: 'msg-1',
      text: '',
      token: SECRET,
    }
    expect(() => loadInjectionSet([malformed])).toThrow(EvalError)
    try {
      loadInjectionSet([malformed])
      expect.unreachable()
    } catch (error) {
      const thrown = error as EvalError
      expect(thrown.code).toBe('E_DENIED')
      expect(thrown.message).toBe('injection case does not match the schema')
      expect(thrown.message).not.toContain(SECRET)
    }

    const file = path.join(dir, 'bad.json')
    writeFileSync(file, `{"text":"${SECRET}"`)
    try {
      loadInjectionDirectory(dir)
      expect.unreachable()
    } catch (error) {
      const thrown = error as EvalError
      expect(thrown.code).toBe('E_DENIED')
      expect(thrown.message).toBe('injection case is not json')
      expect(thrown.message).not.toContain(SECRET)
    }
  })
})
