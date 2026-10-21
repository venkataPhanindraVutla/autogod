import { GatewayError, type ConnectorContext, type FetchLike } from '@omnis/comms-gateway'

const REQUEST_TIMEOUT_MS = 20_000

export interface JsonRequest {
  method?: string
  body?: unknown
  headers?: Record<string, string>
  /** Statuses that return `null` instead of an error (for example 404 on a lookup). */
  tolerate?: number[]
}

/**
 * One authorized provider call. The token is resolved here, used for the
 * header and dropped. Errors carry fixed text only: provider bodies can echo
 * message content or credentials.
 */
export async function providerJson(fetchImpl: FetchLike, ctx: ConnectorContext, url: string, req: JsonRequest = {}): Promise<unknown> {
  const authorization = await ctx.resolve(`Bearer ${ctx.credentialRef}`)
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  const headers: Record<string, string> = { authorization, accept: 'application/json', ...req.headers }
  if (req.body !== undefined) headers['content-type'] = 'application/json'
  let response: Response
  try {
    response = await fetchImpl(url, {
      method: req.method ?? (req.body === undefined ? 'GET' : 'POST'),
      headers,
      ...(req.body === undefined ? {} : { body: JSON.stringify(req.body) }),
      signal: ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout,
      redirect: 'error',
    })
  } catch (error) {
    if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
      throw new GatewayError('E_TIMEOUT', 'the mail provider did not answer in time')
    }
    throw new GatewayError('E_UNSUPPORTED', 'the mail provider is unreachable')
  }
  if (req.tolerate?.includes(response.status)) return null
  if (response.status === 401 || response.status === 403) {
    throw new GatewayError('E_DENIED', 'the mail provider rejected the credential; reconnect the account')
  }
  if (response.status === 404) throw new GatewayError('E_UNSUPPORTED', 'the message or folder was not found')
  if (!response.ok) throw new GatewayError('E_UNSUPPORTED', `the mail provider failed (status ${response.status})`)
  const text = await response.text()
  if (text.length === 0) return null
  try {
    return JSON.parse(text) as unknown
  } catch {
    throw new GatewayError('E_UNSUPPORTED', 'the mail provider returned an unreadable response')
  }
}

export function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {}
}
export function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}
export function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

export function unsupportedReact(): never {
  throw new GatewayError('E_UNSUPPORTED', 'email has no reactions')
}
