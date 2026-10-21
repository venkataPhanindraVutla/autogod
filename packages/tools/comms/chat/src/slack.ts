import {
  GatewayError,
  type Connector,
  type ConnectorContext,
  type PresenceRequest,
  type ProviderInput,
  type ResolvedTarget,
  type SearchHit,
} from '@omnis/comms-gateway'
import { cleanChatText, createHttp, readJson, safeLabel, type HttpOptions } from './http.js'
import { arr, checkedBase, rec, splitId, str, type Rec } from './util.js'

export const SLACK_SCOPES = [
  'channels:history', 'groups:history', 'im:history', 'mpim:history',
  'channels:read', 'groups:read', 'im:read', 'mpim:read', 'users:read',
  'chat:write', 'reactions:read', 'reactions:write', 'search:read',
  'users.profile:read', 'users.profile:write',
] as const

/** Provider as data. Slack takes user scopes in `user_scope`, so the same list goes there. */
export function slackProvider(overrides: Partial<ProviderInput> = {}): ProviderInput {
  return {
    id: 'slack',
    display_name: 'Slack',
    authorization_endpoint: 'https://slack.com/oauth/v2/authorize',
    token_endpoint: 'https://slack.com/api/oauth.v2.access',
    client_id: 'set-from-config',
    scopes: [...SLACK_SCOPES],
    scope_separator: ',',
    token_path: 'authed_user',
    extra_authorization_params: { user_scope: SLACK_SCOPES.join(',') },
    ...overrides,
  }
}

export interface SlackOptions {
  id?: string
  provider?: string
  apiBase?: string
  http?: HttpOptions
}

const AUTH_ERRORS = new Set([
  'not_authed', 'invalid_auth', 'token_revoked', 'token_expired', 'account_inactive',
  'missing_scope', 'not_allowed_token_type', 'no_permission', 'not_in_channel', 'is_archived',
  'restricted_action', 'cant_invite_self',
])
const CHANNEL_ID = /^[CGD][A-Z0-9]{8,}$/
const USER_ID = /^[UW][A-Z0-9]{8,}$/
const MAX_PAGES = 5
const SCAN_CONVERSATIONS = 50
const SCAN_MESSAGES = 50
const SCAN_THREADS = 5

export function createSlackConnector(options: SlackOptions = {}): Connector {
  const base = checkedBase(options.apiBase ?? 'https://slack.com/api', 'slack')
  const http = createHttp(options.http)
  const teams = new Map<string, { id: string; name: string }>()

  async function call(
    method: string,
    params: Rec,
    ctx: ConnectorContext,
    mode: 'get' | 'post' = 'get',
    tolerate: readonly string[] = [],
  ): Promise<Rec> {
    let url = `${base}/${method}`
    const init: RequestInit = { method: mode === 'post' ? 'POST' : 'GET' }
    if (mode === 'post') {
      init.headers = { 'content-type': 'application/json; charset=utf-8' }
      init.body = JSON.stringify(params)
    } else {
      const q = new URLSearchParams()
      for (const [k, v] of Object.entries(params)) if (v !== undefined) q.set(k, String(v))
      const qs = q.toString()
      if (qs) url += `?${qs}`
    }
    const response = await http.request(url, init, ctx)
    const json = rec(await readJson(response))
    if (response.status >= 500) throw new GatewayError('E_UNSUPPORTED', `slack ${method} failed (status ${response.status})`)
    if (json.ok === true) return json
    const label = safeLabel(json.error)
    if (tolerate.includes(label)) return { ...json, ok: false, error: label }
    if (response.status === 401 || response.status === 403 || AUTH_ERRORS.has(label)) {
      throw new GatewayError('E_DENIED', `slack refused ${method} (${label})`)
    }
    throw new GatewayError('E_UNSUPPORTED', `slack ${method} failed (${label})`)
  }

  async function ownTeam(ctx: ConnectorContext): Promise<{ id: string; name: string }> {
    const cached = teams.get(ctx.credentialRef)
    if (cached) return cached
    const out = await call('auth.test', {}, ctx)
    const team = { id: str(out.team_id), name: str(out.team) || 'Slack workspace' }
    teams.set(ctx.credentialRef, team)
    return team
  }

  async function userTarget(input: string, id: string, ctx: ConnectorContext): Promise<ResolvedTarget> {
    const team = await ownTeam(ctx)
    const user = rec((await call('users.info', { user: id }, ctx)).user)
    const profile = rec(user.profile)
    const guest = user.is_restricted === true || user.is_ultra_restricted === true
    const stranger = user.is_stranger === true || (str(user.team_id) !== '' && str(user.team_id) !== team.id)
    const external = guest || stranger
    return {
      input,
      id,
      display_name: cleanChatText(str(profile.display_name) || str(user.real_name) || str(user.name) || id, 100),
      workspace: guest ? `${team.name} (guest)` : stranger ? 'another workspace' : team.name,
      external,
    }
  }

  async function channelTarget(input: string, id: string, ctx: ConnectorContext): Promise<ResolvedTarget> {
    const team = await ownTeam(ctx)
    const channel = rec((await call('conversations.info', { channel: id }, ctx)).channel)
    if (channel.is_im === true && str(channel.user)) {
      const target = await userTarget(input, str(channel.user), ctx)
      return { ...target, id }
    }
    const connect = channel.is_ext_shared === true || channel.is_pending_ext_shared === true
    const name = str(channel.name)
    return {
      input,
      id,
      display_name: cleanChatText(name ? `#${name}` : id, 100),
      workspace: connect ? `${team.name} (Slack Connect)` : team.name,
      external: connect,
    }
  }

  async function lookup(kind: 'channel' | 'user', name: string, ctx: ConnectorContext): Promise<string> {
    const wanted = name.toLowerCase()
    const matches: string[] = []
    let cursor = ''
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const out =
        kind === 'channel'
          ? await call('conversations.list', { types: 'public_channel,private_channel', exclude_archived: true, limit: 200, cursor }, ctx)
          : await call('users.list', { limit: 200, cursor }, ctx)
      for (const item of arr(out[kind === 'channel' ? 'channels' : 'members'])) {
        const names =
          kind === 'channel'
            ? [str(item.name)]
            : [str(item.name), str(rec(item.profile).display_name), str(item.real_name)]
        if (names.some((n) => n !== '' && n.toLowerCase() === wanted)) matches.push(str(item.id))
      }
      cursor = str(rec(out.response_metadata).next_cursor)
      if (!cursor) break
    }
    const unique = [...new Set(matches)]
    if (unique.length === 0) throw new GatewayError('E_UNSUPPORTED', `no ${kind} matches the recipient`)
    if (unique.length > 1) throw new GatewayError('E_UNSUPPORTED', `recipient matches more than one ${kind}; use an id`)
    return unique[0]!
  }

  async function resolveOne(input: string, ctx: ConnectorContext): Promise<ResolvedTarget> {
    const trimmed = input.trim()
    if (CHANNEL_ID.test(trimmed)) return channelTarget(input, trimmed, ctx)
    if (USER_ID.test(trimmed)) return userTarget(input, trimmed, ctx)
    if (trimmed.startsWith('@')) return userTarget(input, await lookup('user', trimmed.slice(1), ctx), ctx)
    const channelName = trimmed.replace(/^#/, '')
    try {
      return await channelTarget(input, await lookup('channel', channelName, ctx), ctx)
    } catch (error) {
      if (trimmed.startsWith('#') || !(error instanceof GatewayError) || error.code !== 'E_UNSUPPORTED') throw error
      return userTarget(input, await lookup('user', trimmed, ctx), ctx)
    }
  }

  function message(m: Rec, channel: string): SearchHit {
    const ts = str(m.ts)
    const threadTs = str(m.thread_ts)
    return {
      id: `${channel}:${ts}`,
      from: cleanChatText(str(m.username) || str(m.user), 100) || undefined,
      snippet: cleanChatText(m.text),
      ...(threadTs ? { thread_id: `${channel}:${threadTs}` } : {}),
    }
  }

  function clientIdOf(m: Rec): string {
    return str(rec(rec(m.metadata).event_payload).client_id)
  }

  return {
    id: options.id ?? 'slack',
    provider: options.provider ?? 'slack',
    untrustedSource: 'chat',

    async resolveTargets(request, ctx) {
      const out: ResolvedTarget[] = []
      for (const recipient of request.recipients) out.push(await resolveOne(recipient, ctx))
      return out
    },

    async send(request, ctx) {
      if (request.recipients.length !== 1) throw new GatewayError('E_UNSUPPORTED', 'slack sends to exactly one channel or user')
      const target = await resolveOne(request.recipients[0]!, ctx)
      let threadTs: string | undefined
      if (request.thread_id) {
        const [threadChannel, ts] = splitId(request.thread_id, 'thread')
        if (threadChannel !== target.id) throw new GatewayError('E_DENIED', 'thread does not belong to the recipient')
        threadTs = ts
      }
      const out = await call(
        'chat.postMessage',
        {
          channel: target.id,
          text: request.body,
          ...(threadTs ? { thread_ts: threadTs } : {}),
          ...(request.client_id ? { metadata: { event_type: 'omnis_send', event_payload: { client_id: request.client_id } } } : {}),
        },
        ctx,
        'post',
      )
      const channel = str(out.channel) || target.id
      const ts = str(out.ts)
      if (!ts) throw new GatewayError('E_UNSUPPORTED', 'slack did not return a message timestamp')
      return { message_id: `${channel}:${ts}`, thread_id: `${channel}:${threadTs ?? ts}` }
    },

    async search(request, ctx) {
      const out = await call('search.messages', { query: request.query, count: request.limit }, ctx)
      return arr(rec(out.messages).matches)
        .slice(0, request.limit)
        .map((m) => message(m, str(rec(m.channel).id)))
    },

    async label() {
      throw new GatewayError('E_UNSUPPORTED', 'slack has no labels')
    },

    async react(request, ctx) {
      const [channel, timestamp] = splitId(request.message_id, 'message')
      const name = request.reaction.replace(/^:|:$/g, '')
      const out = await call(
        request.remove ? 'reactions.remove' : 'reactions.add',
        { channel, timestamp, name },
        ctx,
        'post',
        ['already_reacted', 'no_reaction'],
      )
      return { applied: out.ok === true }
    },

    async status(_request, ctx) {
      const response = await http.request(`${base}/auth.test`, { method: 'GET' }, ctx)
      const json = rec(await readJson(response))
      if (json.ok !== true) throw new GatewayError('E_DENIED', `slack refused auth.test (${safeLabel(json.error)})`)
      const scopes = (response.headers.get('x-oauth-scopes') ?? '').split(',').map((s) => s.trim()).filter(Boolean)
      return { connected: true, scopes, detail: cleanChatText(str(json.team), 100) }
    },

    async getPresence(_request, ctx) {
      const profile = rec((await call('users.profile.get', {}, ctx)).profile)
      const expiration = typeof profile.status_expiration === 'number' ? profile.status_expiration : 0
      return {
        status_text: str(profile.status_text),
        status_emoji: str(profile.status_emoji),
        expires_at: expiration > 0 ? expiration : null,
        availability: null,
      }
    },

    async setPresence(request: PresenceRequest, ctx) {
      if (request.availability !== null) {
        throw new GatewayError('E_UNSUPPORTED', 'slack availability is not settable through users.profile.set')
      }
      await call(
        'users.profile.set',
        { profile: { status_text: request.status_text, status_emoji: request.status_emoji, status_expiration: request.expires_at ?? 0 } },
        ctx,
        'post',
      )
    },

    async findByClientId(req, ctx) {
      // Without a stored channel the only durable trail is the message metadata, so look through recent conversations.
      const conversations = await call(
        'users.conversations',
        { types: 'public_channel,private_channel,mpim,im', exclude_archived: true, limit: SCAN_CONVERSATIONS },
        ctx,
      )
      for (const conversation of arr(conversations.channels)) {
        const channel = str(conversation.id)
        if (!channel) continue
        const history = await call('conversations.history', { channel, limit: SCAN_MESSAGES, include_all_metadata: true }, ctx)
        const messages = arr(history.messages)
        const hit = messages.find((m) => clientIdOf(m) === req.client_id)
        if (hit) return { id: `${channel}:${str(hit.ts)}` }
        // Thread replies do not appear in channel history.
        for (const parent of messages.filter((m) => Number(m.reply_count) > 0).slice(0, SCAN_THREADS)) {
          const replies = await call(
            'conversations.replies',
            { channel, ts: str(parent.ts), limit: SCAN_MESSAGES, include_all_metadata: true },
            ctx,
          )
          const reply = arr(replies.messages).find((m) => clientIdOf(m) === req.client_id)
          if (reply) return { id: `${channel}:${str(reply.ts)}` }
        }
      }
      return null
    },
  }
}

