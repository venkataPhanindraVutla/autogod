import { GatewayError, isAbortError, type ConnectorContext, type FetchLike } from '@omnis/comms-gateway'

export interface HttpOptions {
  fetch?: FetchLike
  /** Injected so tests do not wait. Resolves after `ms`, rejects on abort. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  /** Longest single Retry-After honoured, and the total wait budget per call. */
  maxRetryWaitMs?: number
  maxRetries?: number
  requestTimeoutMs?: number
  now?: () => number
}

const defaultSleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms)
    signal?.addEventListener('abort', () => {
      clearTimeout(timer)
      reject(new GatewayError('E_TIMEOUT', 'cancelled while waiting for the rate limit'))
    }, { once: true })
  })

/** Seconds, or an HTTP date; null when absent or unusable. */
export function parseRetryAfter(value: string | null, now: number): number | null {
  if (value === null) return null
  const secs = Number(value)
  if (Number.isFinite(secs) && secs >= 0) return Math.ceil(secs * 1000)
  const at = Date.parse(value)
  return Number.isNaN(at) ? null : Math.max(0, at - now)
}

export interface Http {
  /** Authenticated request. Handles 429/503 Retry-After within the bound; never echoes bodies into errors. */
  request(url: string, init: RequestInit, ctx: ConnectorContext): Promise<Response>
}

export function createHttp(options: HttpOptions = {}): Http {
  const doFetch: FetchLike = options.fetch ?? ((url, init) => fetch(url, init))
  const sleep = options.sleep ?? defaultSleep
  const maxWait = options.maxRetryWaitMs ?? 30_000
  const maxRetries = options.maxRetries ?? 3
  const timeoutMs = options.requestTimeoutMs ?? 15_000
  const now = options.now ?? Date.now
  return {
    async request(url, init, ctx) {
      let waited = 0
      for (let attempt = 0; ; attempt += 1) {
        // Token is resolved per attempt and only lives in this header object.
        const authorization = await ctx.resolve(`Bearer ${ctx.credentialRef}`)
        const timeout = AbortSignal.timeout(timeoutMs)
        let response: Response
        try {
          response = await doFetch(url, {
            ...init,
            headers: { ...(init.headers as Record<string, string> | undefined), authorization },
            signal: ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout,
            redirect: 'error',
          })
        } catch (error) {
          if (error instanceof GatewayError) throw error
          if (isAbortError(error)) throw new GatewayError('E_TIMEOUT', 'chat service did not answer in time')
          throw new GatewayError('E_UNSUPPORTED', 'chat service unreachable')
        }
        if (response.status !== 429 && response.status !== 503) return response
        const hinted = parseRetryAfter(response.headers.get('retry-after'), now())
        const wait = hinted ?? 1000 * 2 ** attempt
        if (wait > maxWait || waited + wait > maxWait || attempt >= maxRetries) {
          throw new GatewayError('E_TIMEOUT', 'chat service is rate limiting; retry wait exceeds the allowed bound')
        }
        waited += wait
        await sleep(wait, ctx.signal)
      }
    },
  }
}

const SAFE_LABEL = /^[a-z0-9_.-]{1,60}$/i
export function safeLabel(value: unknown): string {
  return typeof value === 'string' && SAFE_LABEL.test(value) ? value : 'unknown'
}

export async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json()
  } catch {
    return null
  }
}

const TEXT_CAP = 2000

/** Chat text is untrusted: strip markup and cap length so a message cannot smuggle structure or bulk. */
export function cleanChatText(raw: unknown, cap = TEXT_CAP): string {
  if (typeof raw !== 'string') return ''
  let text = raw
    // Slack mrkdwn links and mentions: <https://x|label>, <https://x>, <@U1>, <#C1|name>, <!here>
    .replace(/<(https?:[^<>|]+)\|([^<>]*)>/g, '$2')
    .replace(/<(https?:[^<>|]+)>/g, '$1')
    .replace(/<[@#!]([^<>|]*)(?:\|([^<>]*))?>/g, (_m, id: string, label?: string) => label || id)
  text = text
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    // mrkdwn emphasis markers and code fences
    .replace(/```/g, '')
    .replace(/(^|\s)[*_~`]+(\S)/g, '$1$2')
    .replace(/(\S)[*_~`]+(?=\s|$)/g, '$1')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  return text.length > cap ? `${text.slice(0, cap)}…` : text
}

export function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}
