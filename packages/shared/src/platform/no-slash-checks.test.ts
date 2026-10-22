import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const REPO = path.resolve(import.meta.dirname, '../../../..')
const SKIP_DIRS = new Set(['node_modules', 'target', 'dist', '.git', '.turbo', '.claude'])

/**
 * Places where a leading `/` is not an absolute-path check: archive member names and OOXML part
 * names are zip-internal, always `/`-separated, whatever the OS. Anything else must use
 * `isAbsolutePath` (or `isRootedPath`) from `@omnis/shared/platform`.
 */
const ALLOWED = new Set([
  'packages/tools/files-media/archive/src/schema.ts',
  'packages/tools/docs/xlsx/src/chart-inject.ts',
  'packages/tools/docs/docx/src/package.ts',
])

function sources(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) sources(path.join(dir, entry.name), out)
    } else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
      out.push(path.join(dir, entry.name))
    }
  }
  return out
}

describe('T-403 no absolute-path check by leading slash', () => {
  it("no `startsWith('/')` is left in TypeScript source outside archive and OOXML part names", () => {
    const offenders: string[] = []
    for (const file of [...sources(path.join(REPO, 'packages')), ...sources(path.join(REPO, 'apps'))]) {
      const rel = path.relative(REPO, file).split(path.sep).join('/')
      if (ALLOWED.has(rel) || rel.startsWith('packages/shared/src/platform/')) continue
      const lines = readFileSync(file, 'utf8').split('\n')
      lines.forEach((line, i) => {
        if (/startsWith\(\s*(['"`])\/\1\s*\)/.test(line)) offenders.push(`${rel}:${i + 1}`)
      })
    }
    expect(offenders).toEqual([])
  })

  it('the allowlist still names files that need it', () => {
    for (const rel of ALLOWED) {
      expect(readFileSync(path.join(REPO, rel), 'utf8')).toMatch(/startsWith\(\s*(['"`])\/\1\s*\)/)
    }
  })
})
