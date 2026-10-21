import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ESLint } from 'eslint'
import { describe, expect, it, vi } from 'vitest'

// Every test here runs real ESLint (some lint the whole repo), which is I/O bound and
// slow under load, so this file gets 30s instead of the 5s default.
vi.setConfig({ testTimeout: 30_000 })

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

type LintResult = Awaited<ReturnType<ESLint['lintText']>>[number]

async function lint(rel: string, code: string): Promise<LintResult> {
  const eslint = new ESLint({ cwd: root })
  const [result] = await eslint.lintText(code, { filePath: path.join(root, rel) })
  if (!result) throw new Error(`ESLint returned no result for ${rel}`)
  return result
}

function sdkMessages(result: LintResult) {
  return result.messages.filter((message) => message.ruleId === 'omnis/no-openai-sdk')
}

describe('T-004 ModelGateway', () => {
  it('lint blocks direct OpenAI SDK imports outside the gateway', async () => {
    const outside = await lint(
      'packages/harness/src/planner/direct.ts',
      "import OpenAI from 'openai'\nimport { Agent } from '@openai/agents'\n",
    )
    expect(sdkMessages(outside).length).toBe(2)

    const required = await lint(
      'packages/tools/dev-infra/shell/src/call.ts',
      "const sdk = require('openai')\n",
    )
    expect(sdkMessages(required).length).toBe(1)

    const dynamic = await lint(
      'packages/harness/src/executor/late.ts',
      "export async function load() { return import('openai') }\n",
    )
    expect(sdkMessages(dynamic).length).toBe(1)

    const inside = await lint(
      'packages/harness/src/gateway/openai-transport.ts',
      "import OpenAI from 'openai'\n",
    )
    expect(sdkMessages(inside)).toEqual([])

    const unrelated = await lint(
      'packages/harness/src/policy/engine.ts',
      "import { z } from 'zod'\n",
    )
    expect(sdkMessages(unrelated)).toEqual([])
  })
})
