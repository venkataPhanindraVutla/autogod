import { spawn } from 'node:child_process'
import { z } from 'zod'
import { defineTool, type ToolDefinition } from '@omnis/shared'
import { baseEnv } from '@omnis/shared/platform'
import type { GuiHelper, GuiTool } from './helper.js'
import type { InputLockOptions } from './input-lock/index.js'

/**
 * The launcher puts the per-user lock path in the environment of every tool
 * server it starts, and hands the same path to the watchdog's `--lock`. The
 * directory belongs to the launcher, not to this process, so the owner-only
 * check is always on for it (a caller-supplied path skips it by default).
 * Returns null when the launcher did not supply a path: the server must not
 * invent one the watchdog does not know about.
 */
export function inputLockOptionsFromEnv(
  env: NodeJS.ProcessEnv,
): Pick<InputLockOptions, 'lockPath' | 'enforceOwnerOnlyDir'> | null {
  const lockPath = env.OMNIS_INPUT_LOCK_PATH
  if (!lockPath) return null
  return { lockPath, enforceOwnerOnlyDir: true }
}

/** Failure shape the GUI tools already expect from a helper that cannot answer. */
function unavailableHelper(reason: string): GuiHelper {
  return {
    async call() {
      throw new Error(reason)
    },
  }
}

/**
 * Line-JSON session with the macOS helper binary (the protocol native-os also
 * speaks; a tool may not import another tool, so this is its own small copy).
 * One request at a time. No parent environment reaches the helper.
 */
export function createHelperProcess(binary: string | undefined, timeoutMs = 30_000): GuiHelper {
  if (!binary) return unavailableHelper('OMNIS_NATIVE_HELPER (or OMNIS_MACOS_HELPER) is not set')
  const fixtureEnv: Record<string, string> = {}
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && /^OMNIS_([A-Z]+_FIXTURE|GUI_LIVE)$/.test(name)) fixtureEnv[name] = value
  }
  const child = spawn(binary, [], { env: baseEnv(fixtureEnv), stdio: ['pipe', 'pipe', 'ignore'] })
  let dead = false
  let buffer = ''
  const waiting: Array<(line: string | null) => void> = []
  child.on('error', () => {
    dead = true
    for (const resolve of waiting.splice(0)) resolve(null)
  })
  child.on('exit', () => {
    dead = true
    for (const resolve of waiting.splice(0)) resolve(null)
  })
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk: string) => {
    buffer += chunk
    let newline = buffer.indexOf('\n')
    while (newline !== -1) {
      const line = buffer.slice(0, newline)
      buffer = buffer.slice(newline + 1)
      waiting.shift()?.(line)
      newline = buffer.indexOf('\n')
    }
  })
  child.stdin.on('error', () => {})
  let chain: Promise<unknown> = Promise.resolve()
  return {
    call(request) {
      const run = chain.then(
        () =>
          new Promise<unknown>((resolve, reject) => {
            if (dead) return reject(new Error('the helper is not running'))
            const timer = setTimeout(() => {
              reject(new Error('the helper timed out'))
            }, timeoutMs)
            waiting.push((line) => {
              clearTimeout(timer)
              if (line === null) return reject(new Error('the helper exited'))
              try {
                resolve(JSON.parse(line))
              } catch {
                reject(new Error('the helper reply is not JSON'))
              }
            })
            child.stdin.write(`${JSON.stringify(request)}\n`)
          }),
      )
      chain = run.catch(() => undefined)
      return run
    },
  }
}

/** GuiTool carries a capability and a runner; the MCP kit wants a ToolDefinition. */
export function toToolDefinition(tool: GuiTool): ToolDefinition {
  const { capability } = tool
  return defineTool({
    id: capability.id,
    // A capability has no prose field; the id (domain.area.verb) is the honest description.
    description: `GUI automation ${capability.id.replaceAll('.', ' ').replaceAll('_', ' ')} (tier ${capability.tier}, ${capability.rungs.join('/')}).`,
    tier: capability.tier,
    rungs: capability.rungs,
    dry_run: capability.dry_run,
    idempotency_key: capability.idempotency_key ?? `${capability.id}:declared`,
    tier_escalation: capability.tier_escalation,
    args: {
      parse: (input: unknown) => capability.args.parse(input),
      toJSONSchema: () => z.toJSONSchema(capability.args) as Record<string, unknown>,
    },
    run: (args, ctx) => tool.run(args, ctx),
  })
}
