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

const SYSTEM_SENTENCE =
  'You are a component of Omnis, a local laptop agent. The user message is a JSON payload; follow its "task" field.'
const FORMAT_SENTENCE = 'Reply with JSON only, matching the response schema.'

interface ResponsesFormat {
  /** The schema as sent, wrapped when the caller's root was not an object. */
  schema: Record<string, unknown>
  wrapped: boolean
}

interface ResponsesBody {
  instructions?: string
  input: string | Array<{ role: 'user'; content: string }>
  format: ResponsesFormat | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** OpenAI wants an object root, so any other root rides inside `result`. */
function formatFrom(schema: Record<string, unknown>): ResponsesFormat {
  const { $schema: _dropped, ...rest } = schema
  if (rest.type === 'object') return { schema: rest, wrapped: false }
  return {
    schema: { type: 'object', properties: { result: rest }, required: ['result'], additionalProperties: false },
    wrapped: true,
  }
}

/** A string goes through as is. An object is split into prefix, schema and payload. */
function buildBody(input: unknown): ResponsesBody {
  if (typeof input === 'string') return { input, format: null }
  const source = isRecord(input) ? input : { input }
  const { schema, json_schema: jsonSchema, instructions, ...rest } = source
  const chosen = schema ?? jsonSchema
  const format = isRecord(chosen) ? formatFrom(chosen) : null
  const prefix = typeof instructions === 'string' && instructions.length > 0 ? `${instructions}\n\n` : ''
  return {
    instructions: `${prefix}${SYSTEM_SENTENCE}${format ? ` ${FORMAT_SENTENCE}` : ''}`,
    input: [{ role: 'user', content: JSON.stringify(rest) }],
    format,
  }
}

/** Joins the output_text parts of every message item. Refusal text is never copied out. */
function replyText(output: unknown): { text: string; refused: boolean } {
  let text = ''
  let refused = false
  if (Array.isArray(output)) {
    for (const item of output) {
      if (!isRecord(item) || item.type !== 'message' || !Array.isArray(item.content)) continue
      for (const part of item.content) {
        if (!isRecord(part)) continue
        if (part.type === 'output_text' && typeof part.text === 'string') text += part.text
        else if (part.type === 'refusal') refused = true
      }
    }
  }
  return { text, refused }
}

function parseReply(output: unknown, format: ResponsesFormat | null): unknown {
  const { text, refused } = replyText(output)
  if (text.length === 0 && refused) throw new GatewayError('E_DENIED', 'the model refused the request')
  if (!format) return text
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new GatewayError('E_UNSUPPORTED', 'model reply was not valid JSON')
  }
  if (!format.wrapped) return parsed
  if (!isRecord(parsed) || !('result' in parsed)) throw new GatewayError('E_UNSUPPORTED', 'model reply was not valid JSON')
  return parsed.result
}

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
      const mapped = buildBody(request.input)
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
            ...(mapped.instructions === undefined ? {} : { instructions: mapped.instructions }),
            input: mapped.input,
            ...(mapped.format
              ? { text: { format: { type: 'json_schema', name: 'omnis_output', schema: mapped.format.schema, strict: false } } }
              : {}),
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
        output: parseReply(parsed.data.output, mapped.format),
        usage: {
          inputTokens: parsed.data.usage.input_tokens,
          outputTokens: parsed.data.usage.output_tokens,
        },
      }
    },
  }
}
