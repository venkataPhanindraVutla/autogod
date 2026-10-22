import type { GatewayConfig, ModelAlias } from './config.js'
import { ModelAliasSchema } from './config.js'
import { BudgetExceededError, GatewayError, TransportError } from './errors.js'
import { redact } from './redact.js'
import type { ClientSecret, ModelRequest, ModelResponse, ModelTransport, ModelUsage } from './transport.js'

export interface TraceSpan {
  alias: ModelAlias
  model: string
  store: false
  input: unknown
  output: unknown
  usage: ModelUsage
  attempts: number
}

export interface Tracer {
  record(span: TraceSpan): void
}

export interface GatewayLog {
  write(line: string): void
}

export interface ModelCompletion {
  alias: ModelAlias
  model: string
  output: unknown
  usage: ModelUsage
  store: false
}

export interface ModelGateway {
  resolve(alias: string): string
  complete(alias: string, input: unknown, options?: { signal?: AbortSignal }): Promise<ModelCompletion>
  spentTokens(): number
  /**
   * Mints an ephemeral Realtime client secret for the `voice` alias. `session`
   * must not name a model: the alias resolves it here. The secret is never logged or traced.
   */
  mintRealtimeSecret(
    session: Record<string, unknown>,
    options?: { signal?: AbortSignal },
  ): Promise<ClientSecret & { callsUrl: string; ttlSeconds: number }>
  /** Realtime session defaults from config (reasoning effort). */
  realtimeConfig(): GatewayConfig['realtime']
}

function tokensOf(usage: ModelUsage): number {
  return usage.inputTokens + usage.outputTokens
}

/**
 * Single entry for model calls. Aliases come from config. A name that is
 * not an alias throws E_UNSUPPORTED rather than being sent through.
 */
export function createModelGateway(options: {
  config: GatewayConfig
  transport: ModelTransport
  tracer?: Tracer
  log?: GatewayLog
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
}): ModelGateway {
  const { config, transport } = options
  const tracer = options.tracer
  const log = options.log
  const sleep =
    options.sleep ??
    ((ms: number, signal?: AbortSignal) =>
      new Promise<void>((resolve, reject) => {
        if (ms === 0) {
          resolve()
          return
        }
        const timer = setTimeout(resolve, ms)
        signal?.addEventListener(
          'abort',
          () => {
            clearTimeout(timer)
            reject(new GatewayError('E_TIMEOUT', 'aborted while waiting to retry'))
          },
          { once: true },
        )
      }))
  let spent = 0

  function resolve(alias: string): string {
    const parsed = ModelAliasSchema.safeParse(alias)
    if (!parsed.success) {
      throw new GatewayError(
        'E_UNSUPPORTED',
        `unknown model alias "${alias}"; expected one of fast, reason, computer, voice, embed, transcribe`,
      )
    }
    return config.aliases[parsed.data]
  }

  return {
    resolve,
    spentTokens: () => spent,
    realtimeConfig: () => config.realtime,
    async mintRealtimeSecret(session, callOptions) {
      if (!transport.mintClientSecret) {
        throw new GatewayError('E_UNSUPPORTED', 'this transport cannot mint realtime client secrets')
      }
      const model = resolve('voice')
      const secret = await transport.mintClientSecret({
        url: config.realtime.clientSecretsUrl,
        session: { ...session, model },
        ttlSeconds: config.realtime.secretTtlSeconds,
        signal: callOptions?.signal,
      })
      // No span and no value in the log: only the fact that a secret was minted.
      log?.write(JSON.stringify({ event: 'model.mint_client_secret', alias: 'voice', ttlSeconds: config.realtime.secretTtlSeconds }))
      return { ...secret, callsUrl: config.realtime.callsUrl, ttlSeconds: config.realtime.secretTtlSeconds }
    },
    async complete(alias, input, callOptions) {
      const signal = callOptions?.signal
      if (signal?.aborted) {
        throw new GatewayError('E_TIMEOUT', 'aborted before the model call')
      }
      const model = resolve(alias)
      const parsedAlias = ModelAliasSchema.parse(alias)
      if (spent >= config.budget.maxTotalTokens) {
        throw new BudgetExceededError(
          `token budget of ${config.budget.maxTotalTokens} is already spent (${spent})`,
        )
      }
      const request: ModelRequest = {
        alias: parsedAlias,
        model,
        input,
        store: false,
        signal,
      }
      let response: ModelResponse | undefined
      let attempts = 0
      let lastError: unknown
      while (attempts < config.retry.maxAttempts) {
        if (signal?.aborted) {
          throw new GatewayError('E_TIMEOUT', 'aborted before the model call')
        }
        attempts += 1
        try {
          response = await transport.complete(request)
          break
        } catch (error) {
          lastError = error
          const retriable = error instanceof TransportError && error.retriable
          if (!retriable || attempts >= config.retry.maxAttempts) throw error
          await sleep(config.retry.backoffMs, signal)
        }
      }
      if (!response) {
        throw lastError instanceof Error ? lastError : new TransportError('model transport failed', false)
      }
      const used = tokensOf(response.usage)
      spent += used
      const span: TraceSpan = {
        alias: parsedAlias,
        model,
        store: false,
        input: redact(input),
        output: redact(response.output),
        usage: response.usage,
        attempts,
      }
      tracer?.record(span)
      log?.write(JSON.stringify(redact({ event: 'model.complete', span })))
      if (spent > config.budget.maxTotalTokens) {
        throw new BudgetExceededError(
          `token budget of ${config.budget.maxTotalTokens} exceeded at ${spent}`,
        )
      }
      return {
        alias: parsedAlias,
        model,
        output: response.output,
        usage: response.usage,
        store: false,
      }
    },
  }
}
