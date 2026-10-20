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

export interface ModelTransport {
  complete(request: ModelRequest): Promise<ModelResponse>
}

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
  apiKey: string
  fetchImpl?: typeof fetch
}): ModelTransport {
  const fetchImpl = options.fetchImpl ?? fetch
  return {
    async complete(request) {
      if (request.store !== false) {
        throw new GatewayError('E_UNSUPPORTED', 'Responses calls must set store: false')
      }
      let response: Response
      try {
        response = await fetchImpl(options.endpoint, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${options.apiKey}`,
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
