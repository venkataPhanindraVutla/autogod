import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const src = import.meta.dirname

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) return walk(full)
    return /\.(ts|tsx)$/.test(entry.name) ? [full] : []
  })
}

const rel = (file: string) => path.relative(src, file).split(path.sep).join('/')
/** Fixtures, the dev-only mock app and test helpers are not production paths. */
const nonProduction = (file: string) => /^(fixtures|dev|testing)\//.test(rel(file)) || /\.test\.tsx?$/.test(file)

const specifiers = (text: string) => [...text.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)].map((m) => m[1] as string)

describe('T-305 production sources', () => {
  it('Production build has no fixture imports', () => {
    const offenders: string[] = []
    for (const file of walk(src).filter((f) => !nonProduction(f))) {
      for (const specifier of specifiers(readFileSync(file, 'utf8'))) {
        if (/(^|\/)(fixtures|testing)(\/|$)/.test(specifier)) offenders.push(`${rel(file)} -> ${specifier}`)
      }
    }
    expect(offenders).toEqual([])
  })

  it('the only route to dev code is a dynamic import behind import.meta.env.DEV in main.tsx', () => {
    const importers: string[] = []
    for (const file of walk(src).filter((f) => !nonProduction(f))) {
      if (specifiers(readFileSync(file, 'utf8')).some((s) => /(^|\/)dev(\/|$)/.test(s))) importers.push(rel(file))
    }
    expect(importers).toEqual(['main.tsx'])
    const main = readFileSync(path.join(src, 'main.tsx'), 'utf8')
    expect(main).toMatch(/import\.meta\.env\.DEV\s*&&[^]*import\('\.\/dev\/MockApp'\)/)
    expect(main).not.toMatch(/^import .*['"]\.\/dev\//m)
  })

  it('production code never names the voice approval method', () => {
    for (const file of walk(src).filter((f) => !nonProduction(f))) {
      const text = readFileSync(file, 'utf8')
      expect(text, rel(file)).not.toMatch(/method:\s*['"]voice['"]/)
    }
  })
})
