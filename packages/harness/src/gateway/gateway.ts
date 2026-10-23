import type { GatewayConfig, ModelAlias } from './config.js'
import { ModelAliasSchema } from './config.js'
import { BudgetExceededError, GatewayError, TransportError } from './errors.js'
import { redact } from './redact.js'
import { isTrustedModel } from '../policy/model-trust.js'
import type { ClientSecret, EmbedResponse, ModelRequest, ModelResponse, ModelTransport, ModelUsage } from './transport.js'

export interface TraceSpan {
  alias: ModelAlias
  model: string
  store: false
  /** Absent when the call set `record_content: false`. */
  input?: unknown
  /** Absent when the call set `record_content: false`. */
  output?: unknown
  usage: ModelUsage
  attempts: number
  /** Present only for `record_content: false` calls: metadata in place of content. */
  content?: false
  inputLength?: number
  outputLength?: number
  latencyMs?: number
  status?: 'ok'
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
  /**
   * ADR-0014: whether the model behind the alias is trusted to plan. A gateway without this (a test fake) counts as
   * trusted; the real gateway always answers.
   */
  trusted?(alias: string): boolean
  /**
   * `record_content: false` keeps input, output and tool arguments out of the log and trace;
   * only metadata and lengths are recorded. Defaults to true.
   */
  complete(alias: string, input: unknown, options?: { signal?: AbortSignal; record_content?: boolean }): Promise<ModelCompletion>
  /** One vector via the embeddings endpoint. Same retry, budget, redaction and tracing as `complete`. */
  embed(text: string, options?: { signal?: AbortSignal; record_content?: boolean }): Promise<number[]>
  /** One call for many inputs (the caller keeps batches to 100 or fewer). Vectors come back in input order. */
  embedMany(texts: string[], options?: { signal?: AbortSignal; record_content?: boolean }): Promise<number[][]>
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

function lengthOf(value: unknown): number {
  if (typeof value === 'string') return value.length
  try {
    return JSON.stringify(value)?.length ?? 0
  } catch {
    return 0
  }
}

function errorCodeOf(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' ? code : error instanceof TransportError ? 'E_TRANSPORT' : 'E_UNKNOWN'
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
    trusted: (alias) => isTrustedModel(resolve(alias), config.trustedModels),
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
    embed: async (text, callOptions) => (await embedBatch([text], callOptions))[0] as number[],
    embedMany: (texts, callOptions) => embedBatch(texts, callOptions),
    async complete(alias, input, callOptions) {
      const recordContent = callOptions?.record_content !== false
      const started = Date.now()
      try {
        return await completeOnce(alias, input, callOptions, recordContent, started)
      } catch (error) {
        // Metadata only: the error message could quote the input.
        if (!recordContent) {
          log?.write(JSON.stringify({ event: 'model.complete', alias, status: 'error', error_code: errorCodeOf(error), inputLength: lengthOf(input), latencyMs: Date.now() - started }))
        }
        throw error
      }
    },
  }

  async function embedBatch(
    texts: string[],
    callOptions: { signal?: AbortSignal; record_content?: boolean } | undefined,
  ): Promise<number[][]> {
    const recordContent = callOptions?.record_content !== false
    const signal = callOptions?.signal
    const started = Date.now()
    try {
      if (signal?.aborted) throw new GatewayError('E_TIMEOUT', 'aborted before the model call')
      const model = resolve('embed')
      if (!transport.embed) throw new GatewayError('E_UNSUPPORTED', 'this transport cannot embed')
      if (spent >= config.budget.maxTotalTokens) {
        throw new BudgetExceededError(`token budget of ${config.budget.maxTotalTokens} is already spent (${spent})`)
      }
      let response: EmbedResponse | undefined
      let attempts = 0
      while (!response) {
        if (signal?.aborted) throw new GatewayError('E_TIMEOUT', 'aborted before the model call')
        attempts += 1
        try {
          response = await transport.embed({ url: config.embeddings.url, model, input: texts, signal })
        } catch (error) {
          const retriable = error instanceof TransportError && error.retriable
          if (!retriable || attempts >= config.retry.maxAttempts) throw error
          await sleep(config.retry.backoffMs, signal)
        }
      }
      const usage: ModelUsage = { inputTokens: response.usage.inputTokens, outputTokens: 0 }
      spent += tokensOf(usage)
      // Vectors are never traced: they are large and add nothing a reader can use.
      const span: TraceSpan = recordContent
        ? { alias: 'embed', model, store: false, input: redact(texts), usage, attempts }
        : { alias: 'embed', model, store: false, usage, attempts, content: false, inputLength: lengthOf(texts), latencyMs: Date.now() - started, status: 'ok' }
      tracer?.record(span)
      log?.write(JSON.stringify(redact({ event: 'model.embed', span })))
      if (spent > config.budget.maxTotalTokens) {
        throw new BudgetExceededError(`token budget of ${config.budget.maxTotalTokens} exceeded at ${spent}`)
      }
      return response.embeddings
    } catch (error) {
      if (!recordContent) {
        log?.write(JSON.stringify({ event: 'model.embed', alias: 'embed', status: 'error', error_code: errorCodeOf(error), inputLength: lengthOf(texts), latencyMs: Date.now() - started }))
      }
      throw error
    }
  }

  async function completeOnce(
    alias: string,
    input: unknown,
    callOptions: { signal?: AbortSignal } | undefined,
    recordContent: boolean,
    started: number,
  ): Promise<ModelCompletion> {
    {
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
      const span: TraceSpan = recordContent
        ? {
            alias: parsedAlias,
            model,
            store: false,
            input: redact(input),
            output: redact(response.output),
            usage: response.usage,
            attempts,
          }
        : {
            alias: parsedAlias,
            model,
            store: false,
            usage: response.usage,
            attempts,
            content: false,
            inputLength: lengthOf(input),
            outputLength: lengthOf(response.output),
            latencyMs: Date.now() - started,
            status: 'ok',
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
    }
  }
}
