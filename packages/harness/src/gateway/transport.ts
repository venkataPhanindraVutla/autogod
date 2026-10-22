import { z } from 'zod'
import type { ModelAlias } from './config.js'
import { GatewayError, TransportError } from './errors.js'

export interface ModelRequest {
  alias: ModelAlias
  model: string
  input: unknown
  /** Literal false. Responses calls are not stored at the provider. */
  store: false
  signal?: AbortSignal
}

export interface ModelUsage {
  inputTokens: number
  outputTokens: number
}

export interface ModelResponse {
  output: unknown
  usage: ModelUsage
}

export interface ClientSecretRequest {
  url: string
  /** The full Realtime session object, sent as `{ session }`. */
  session: Record<string, unknown>
  ttlSeconds: number
  signal?: AbortSignal
}

export interface ClientSecret {
  value: string
  /** Epoch seconds, when the provider reports it. */
  expiresAt: number | null
}

export interface EmbedRequest {
  url: string
  model: string
  input: string[]
  signal?: AbortSignal
}

export interface EmbedResponse {
  /** One vector per input, in input order. */
  embeddings: number[][]
  usage: { inputTokens: number }
}

export interface ModelTransport {
  complete(request: ModelRequest): Promise<ModelResponse>
  /** Posts `{model, input}` to the embeddings endpoint. */
  embed?(request: EmbedRequest): Promise<EmbedResponse>
  /** Mints a short-lived client secret. The long-lived key never leaves the transport's closure. */
  mintClientSecret?(request: ClientSecretRequest): Promise<ClientSecret>
}

const ClientSecretBodySchema = z.object({
  value: z.string().min(1),
  expires_at: z.number().optional(),
})

const EmbeddingsBodySchema = z.object({
  data: z.array(z.object({ index: z.number().int().nonnegative().optional(), embedding: z.array(z.number()) })),
  usage: z.object({ prompt_tokens: z.number().int().nonnegative() }),
})

const ResponsesBodySchema = z.object({
  output: z.unknown(),
  usage: z.object({
    input_tokens: z.number().int().nonnegative(),
    output_tokens: z.number().int().nonnegative(),
  }),
})

/**
 * Responses API transport. The provider key stays in this closure and is
 * never copied into an error message. `store` is hard-coded false.
 */
export function createResponsesTransport(options: {
  endpoint: string
  /** A function is read on every call so a key set after start-up is picked up. */
  apiKey: string | (() => Promise<string>)
  fetchImpl?: typeof fetch
}): ModelTransport {
  const fetchImpl = options.fetchImpl ?? fetch
  const keyOf = async (): Promise<string> => {
    if (typeof options.apiKey === 'string') return options.apiKey
    try {
      return await options.apiKey()
    } catch {
      // Fixed text: the reader's error may name the credential store.
      throw new GatewayError('E_UNSUPPORTED', 'model API key is not available')
    }
  }
  return {
    async mintClientSecret(request) {
      const apiKey = await keyOf()
      let response: Response
      try {
        response = await fetchImpl(request.url, {
          method: 'POST',
          headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            expires_after: { anchor: 'created_at', seconds: request.ttlSeconds },
            session: request.session,
          }),
          signal: request.signal,
        })
      } catch {
        throw new TransportError('client secret transport failed', true)
      }
      if (!response.ok) {
        throw new TransportError(`client secret transport status ${response.status}`, response.status === 429 || response.status >= 500)
      }
      let body: unknown
      try {
        body = await response.json()
      } catch {
        throw new GatewayError('E_UNSUPPORTED', 'client secret body was not JSON')
      }
      const parsed = ClientSecretBodySchema.safeParse(body)
      if (!parsed.success) throw new GatewayError('E_UNSUPPORTED', 'client secret body had no value')
      return { value: parsed.data.value, expiresAt: parsed.data.expires_at ?? null }
    },
    async embed(request) {
      const apiKey = await keyOf()
      let response: Response
      try {
        response = await fetchImpl(request.url, {
          method: 'POST',
          headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
          body: JSON.stringify({ model: request.model, input: request.input }),
          signal: request.signal,
        })
      } catch {
        throw new TransportError('embeddings transport failed', true)
      }
      if (!response.ok) {
        throw new TransportError(`embeddings transport status ${response.status}`, response.status === 429 || response.status >= 500)
      }
      let body: unknown
      try {
        body = await response.json()
      } catch {
        throw new GatewayError('E_UNSUPPORTED', 'embeddings body was not JSON')
      }
      const parsed = EmbeddingsBodySchema.safeParse(body)
      if (!parsed.success || parsed.data.data.length !== request.input.length) {
        throw new GatewayError('E_UNSUPPORTED', 'embeddings body did not match the request; no usage was assumed')
      }
      const rows = parsed.data.data.map((row, position) => ({ index: row.index ?? position, embedding: row.embedding }))
      rows.sort((a, b) => a.index - b.index)
      return { embeddings: rows.map((row) => row.embedding), usage: { inputTokens: parsed.data.usage.prompt_tokens } }
    },
    async complete(request) {
      if (request.store !== false) {
        throw new GatewayError('E_UNSUPPORTED', 'Responses calls must set store: false')
      }
      const apiKey = await keyOf()
      let response: Response
      try {
        response = await fetchImpl(options.endpoint, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${apiKey}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            model: request.model,
            input: request.input,
            store: false,
          }),
          signal: request.signal,
        })
      } catch {
        throw new TransportError('model transport failed', true)
      }
      if (!response.ok) {
        const retriable = response.status === 429 || response.status >= 500
        throw new TransportError(`model transport status ${response.status}`, retriable)
      }
      let body: unknown
      try {
        body = await response.json()
      } catch {
        throw new GatewayError('E_UNSUPPORTED', 'Responses body was not JSON and usage was not recorded')
      }
      const parsed = ResponsesBodySchema.safeParse(body)
      if (!parsed.success) {
        throw new GatewayError(
          'E_UNSUPPORTED',
          'Responses body did not include output and token usage; no usage was assumed',
        )
      }
      return {
        output: parsed.data.output,
        usage: {
          inputTokens: parsed.data.usage.input_tokens,
          outputTokens: parsed.data.usage.output_tokens,
        },
      }
    },
  }
}
