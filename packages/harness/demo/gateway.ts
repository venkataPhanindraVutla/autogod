import type { ModelCompletion, ModelGateway } from '../src/gateway/index.js'
import { DemoError } from './errors.js'

export interface ScriptedGateway {
  gateway: ModelGateway
  /** Aliases passed to `complete`. `resolve` is not a model call and is tracked separately. */
  aliases: string[]
  resolved: string[]
}

function completion(alias: 'fast' | 'reason', output: unknown): ModelCompletion {
  return {
    alias,
    model: 'not-called',
    output,
    usage: { inputTokens: 0, outputTokens: 0 },
    store: false,
  }
}

/**
 * In-process stand-in for ModelGateway. `classifyIntent` asks for `fast` and
 * `planGraph` asks for `reason`. This object has no transport and does not
 * resolve an alias to a provider model.
 */
export function createScriptedGateway(steps: { fast: unknown; reason?: unknown }): ScriptedGateway {
  const aliases: string[] = []
  const resolved: string[] = []
  return {
    aliases,
    resolved,
    gateway: {
      resolve(alias) {
        resolved.push(alias)
        throw new DemoError('E_UNSUPPORTED', 'the demo gateway does not resolve a model')
      },
      spentTokens() {
        return 0
      },
      async complete(alias, _input, options) {
        if (options?.signal?.aborted) {
          throw new DemoError('E_TIMEOUT', 'aborted before the model call')
        }
        aliases.push(alias)
        if (alias === 'fast') return completion('fast', steps.fast)
        if (alias === 'reason') {
          if (steps.reason === undefined) {
            throw new DemoError('E_UNSUPPORTED', 'the demo gateway has no plan')
          }
          return completion('reason', steps.reason)
        }
        throw new DemoError('E_UNSUPPORTED', 'the demo gateway only answers fast and reason')
      },
    },
  }
}
