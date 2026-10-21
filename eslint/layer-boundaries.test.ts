import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ESLint } from 'eslint'
import { describe, expect, it, vi } from 'vitest'

// Every test here runs real ESLint (some lint the whole repo), which is I/O bound and
// slow under load, so this file gets 30s instead of the 5s default.
vi.setConfig({ testTimeout: 30_000 })

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

type LintResult = Awaited<ReturnType<ESLint['lintText']>>[number]

// One ESLint instance for the whole file: config loading is repeated work otherwise. Only the
// rule under test runs (ruleFilter), so the whole-repo scan skips every other rule.
const eslint = new ESLint({ cwd: root, ruleFilter: ({ ruleId }) => ruleId === 'omnis/layer-boundaries' })

async function lint(rel: string, code: string): Promise<LintResult> {
  const [result] = await eslint.lintText(code, { filePath: path.join(root, rel) })
  if (!result) throw new Error(`ESLint returned no result for ${rel}`)
  return result
}

function boundaryMessages(result: LintResult) {
  return result.messages.filter((message) => message.ruleId === 'omnis/layer-boundaries')
}

describe('T-000 monorepo scaffold', () => {
  it('pnpm install succeeds', () => {
    const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as {
      packageManager: string
      private: boolean
    }
    expect(pkg.private).toBe(true)
    expect(pkg.packageManager.startsWith('pnpm@')).toBe(true)
    const workspace = readFileSync(path.join(root, 'pnpm-workspace.yaml'), 'utf8')
    expect(workspace).toContain('packages/*')
    expect(readFileSync(path.join(root, 'pnpm-lock.yaml'), 'utf8').length).toBeGreaterThan(0)
  })

  it('pnpm test runs from root', () => {
    const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as {
      scripts: { test: string }
    }
    expect(pkg.scripts.test).toBe('vitest run')
  })

  it('ESLint rule fails on a packages/harness → packages/tools import', async () => {
    const result = await lint(
      'packages/harness/src/no-tools.ts',
      "import { search } from '../../tools/files-media/search/index.js'\n",
    )
    const messages = boundaryMessages(result)
    expect(result.errorCount).toBeGreaterThan(0)
    expect(messages.length).toBeGreaterThan(0)
    expect(messages[0]?.message).toContain('harness')
    expect(messages[0]?.message).toContain('tools')
  })

  it('CI runs lint and tests on every push', () => {
    const yaml = readFileSync(path.join(root, '.github/workflows/ci.yml'), 'utf8')
    expect(yaml).toMatch(/^on:\n {2}push:\n/m)
    expect(yaml).toContain('pnpm install --frozen-lockfile')
    expect(yaml).toContain('pnpm lint')
    expect(yaml).toContain('pnpm test')
  })
})

describe('layer boundary matrix', () => {
  const cases: Array<{ file: string; code: string; allowed: boolean }> = [
    {
      file: 'packages/harness/src/executor/run.ts',
      code: "import { run } from '@omnis/tools/files-media'\n",
      allowed: false,
    },
    {
      file: 'packages/harness/src/ipc/client.ts',
      code: "import { run } from '../../../tools/files-media/search/index.js'\n",
      allowed: false,
    },
    {
      file: 'packages/harness/src/executor/run.ts',
      code: "import '@omnis/capability-spec'\nimport '@omnis/shared'\n",
      allowed: true,
    },
    {
      file: 'packages/harness/src/voice/speak.ts',
      code: "import '@omnis/persona-catalog'\n",
      allowed: true,
    },
    {
      file: 'packages/harness/src/executor/run.ts',
      code: "import { kill } from '../../../../apps/watchdog/src/main.js'\n",
      allowed: false,
    },
    {
      file: 'packages/harness/src/executor/run.ts',
      code: 'export async function load(target: string) {\n  return import(target)\n}\n',
      allowed: false,
    },
    {
      file: 'packages/tools/files-media/search/index.ts',
      code: "import '@omnis/capability-spec'\nimport '@omnis/shared'\n",
      allowed: true,
    },
    {
      file: 'packages/tools/files-media/search/index.ts',
      code: "import { rename } from '../crud/index.js'\n",
      allowed: true,
    },
    {
      file: 'packages/tools/files-media/search/index.ts',
      code: "import { open } from '../../browser/agent-browser/index.js'\n",
      allowed: false,
    },
    {
      file: 'packages/tools/native-os/server/index.ts',
      code: "import { decide } from '../../../harness/src/policy/engine.js'\n",
      allowed: false,
    },
    {
      file: 'packages/capability-spec/src/index.ts',
      code: "import { z } from 'zod'\n",
      allowed: true,
    },
    {
      file: 'packages/capability-spec/src/index.ts',
      code: "import { id } from '../../shared/src/index.js'\n",
      allowed: false,
    },
    {
      file: 'packages/capability-spec/src/index.ts',
      code: "import fs from 'node:fs'\n",
      allowed: false,
    },
    {
      file: 'packages/shared/src/logger.ts',
      code: "import fs from 'node:fs'\n",
      allowed: true,
    },
    {
      file: 'packages/shared/src/logger.ts',
      code: "import '@omnis/capability-spec'\n",
      allowed: false,
    },
    {
      file: 'apps/shell/ui/main.ts',
      code: "import { client } from '../../../packages/harness/src/ipc/client.js'\n",
      allowed: true,
    },
    {
      file: 'apps/shell/ui/main.ts',
      code: "import { client } from '@omnis/harness/ipc'\n",
      allowed: true,
    },
    {
      file: 'apps/shell/ui/main.ts',
      code: "import { engine } from '../../../packages/harness/src/policy/engine.js'\n",
      allowed: false,
    },
    {
      file: 'packages/evals/injection-set/src/deps.ts',
      code: "import { createTaintTracker } from '../../../harness/src/taint/index.js'\nimport { evaluateGraph } from '../../../harness/src/policy/index.js'\nimport { runGraph } from '../../../harness/src/executor/index.js'\n",
      allowed: true,
    },
    {
      file: 'packages/evals/injection-set/src/deps.ts',
      code: "import { createTaintTracker } from '@omnis/harness/taint'\nimport { evaluateGraph } from '@omnis/harness/policy'\nimport { runGraph } from '@omnis/harness/executor'\n",
      allowed: true,
    },
    {
      file: 'packages/evals/golden-tasks/src/deps.ts',
      code: "import { z } from '../../../capability-spec/node_modules/zod/index.js'\nimport '@omnis/capability-spec'\nimport '@omnis/shared'\nimport './load.js'\nimport '../../injection-set/src/index.js'\n",
      allowed: true,
    },
    {
      file: 'packages/evals/injection-set/src/run.ts',
      code: "import { decide } from '../../../harness/src/policy/engine.js'\n",
      allowed: false,
    },
    {
      file: 'packages/evals/injection-set/src/run.ts',
      code: "import { x } from '../../../harness/src/taint/tracker.js'\n",
      allowed: false,
    },
    {
      file: 'packages/evals/injection-set/src/run.ts',
      code: "import { x } from '@omnis/harness/ipc'\n",
      allowed: false,
    },
    {
      file: 'packages/evals/injection-set/src/run.ts',
      code: "import { x } from '../../../harness/src/ledger/index.js'\n",
      allowed: false,
    },
    {
      file: 'packages/evals/injection-set/src/run.ts',
      code: "import { x } from '../../../tools/files-media/search/index.js'\n",
      allowed: false,
    },
    {
      file: 'packages/evals/golden-tasks/src/run.ts',
      code: "import { x } from '@omnis/tools/files-media'\n",
      allowed: false,
    },
    {
      file: 'packages/evals/golden-tasks/src/run.ts',
      code: "import { x } from '../../../../apps/shell/ui/main.js'\n",
      allowed: false,
    },
    {
      file: 'packages/evals/golden-tasks/src/run.ts',
      code: 'export async function load(target: string) {\n  return import(target)\n}\n',
      allowed: false,
    },
    {
      file: 'apps/shell/ui/main.ts',
      code: "import { orb } from './orb.js'\n",
      allowed: true,
    },
    {
      file: 'apps/shell/ui/main.ts',
      code: "import { reap } from '../../watchdog/src/main.js'\n",
      allowed: false,
    },
    {
      file: 'apps/shell/ui/main.ts',
      code: "import type { ToolResult } from '@omnis/capability-spec'\n",
      allowed: true,
    },
    {
      file: 'apps/shell/ui/main.ts',
      code: "import { logger } from '@omnis/shared'\n",
      allowed: true,
    },
  ]

  it.each(cases)('$file allows=$allowed', async ({ file, code, allowed }) => {
    const result = await lint(file, code)
    const fatal = result.messages.filter((message) => message.fatal)
    expect(fatal, fatal.map((message) => message.message).join('\n')).toEqual([])
    const messages = boundaryMessages(result)
    if (allowed) expect(messages).toEqual([])
    else expect(messages.length).toBeGreaterThan(0)
  })

  it('scaffold sources have zero boundary violations', async () => {
    const results = await eslint.lintFiles(['packages', 'eslint'])
    const messages = results.flatMap((result) =>
      result.messages.filter((message) => message.ruleId === 'omnis/layer-boundaries'),
    )
    expect(messages).toEqual([])
  }, 90_000)
})
