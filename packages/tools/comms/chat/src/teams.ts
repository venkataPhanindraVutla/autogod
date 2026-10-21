import {
  GatewayError,
  type Connector,
  type ConnectorContext,
  type PresenceRequest,
  type PresenceState,
  type ProviderInput,
  type ResolvedTarget,
  type SearchHit,
} from '@omnis/comms-gateway'
import { cleanChatText, createHttp, escapeHtml, readJson, safeLabel, type HttpOptions } from './http.js'
import { arr, checkedBase, rec, str, type Rec } from './util.js'

export const TEAMS_SCOPES = [
  'offline_access', 'User.Read', 'User.ReadBasic.All', 'Chat.ReadWrite', 'ChannelMessage.Send',
  'ChatMessage.Read', 'Team.ReadBasic.All', 'Channel.ReadBasic.All', 'ChannelMessage.Read.All',
  'Presence.ReadWrite', 'Sites.Read.All',
] as const

export function teamsProvider(overrides: Partial<ProviderInput> = {}): ProviderInput {
  return {
    id: 'teams',
    display_name: 'Microsoft Teams',
    authorization_endpoint: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
    token_endpoint: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
    client_id: 'set-from-config',
    scopes: [...TEAMS_SCOPES],
    ...overrides,
  }
}

export interface TeamsOptions {
  id?: string
  provider?: string
  graphBase?: string
  http?: HttpOptions
  now?: () => number
}

const SEP = '|'
const MARKER = 'data-omnis-cid'
const SCAN_CONTAINERS = 20
const SCAN_MESSAGES = 30
const SCAN_REPLY_PARENTS = 5

const AVAILABILITY: Record<string, { availability: string; activity: string }> = {
  available: { availability: 'Available', activity: 'Available' },
  busy: { availability: 'Busy', activity: 'Busy' },
  dnd: { availability: 'DoNotDisturb', activity: 'DoNotDisturb' },
  away: { availability: 'Away', activity: 'Away' },
  offline: { availability: 'Offline', activity: 'OffWork' },
}

function enc(value: string): string {
  if (value.includes(SEP)) throw new GatewayError('E_UNSUPPORTED', 'identifier contains a reserved character')
  return value
}
const segment = (value: string) => encodeURIComponent(value)

type Place =
  | { kind: 'chat'; chat: string }
  | { kind: 'channel'; team: string; channel: string }

/** `chat|<chat>|<msg>` or `channel|<team>|<channel>|<msg>[|<reply>]`; thread ids drop the msg part's reply. */
function messageId(place: Place, ...ids: string[]): string {
  return place.kind === 'chat'
    ? ['chat', enc(place.chat), ...ids.map(enc)].join(SEP)
    : ['channel', enc(place.team), enc(place.channel), ...ids.map(enc)].join(SEP)
}

function parseMessageId(id: string): { place: Place; ids: string[] } {
  const parts = id.split(SEP)
  if (parts[0] === 'chat' && parts.length >= 3) return { place: { kind: 'chat', chat: parts[1]! }, ids: parts.slice(2) }
  if (parts[0] === 'channel' && parts.length >= 4) {
    return { place: { kind: 'channel', team: parts[1]!, channel: parts[2]! }, ids: parts.slice(3) }
  }
  throw new GatewayError('E_UNSUPPORTED', 'message id is malformed')
}

function messagesPath(place: Place): string {
  return place.kind === 'chat'
    ? `/chats/${segment(place.chat)}/messages`
    : `/teams/${segment(place.team)}/channels/${segment(place.channel)}/messages`
}

export function createTeamsConnector(options: TeamsOptions = {}): Connector {
  const base = checkedBase(options.graphBase ?? 'https://graph.microsoft.com/v1.0', 'graph')
  const http = createHttp(options.http)
  const now = options.now ?? Date.now
  const identities = new Map<string, { me: string; tenant: string; tenantName: string }>()

  async function call(
    method: 'GET' | 'POST',
    path: string,
    ctx: ConnectorContext,
    body?: unknown,
    tolerate: readonly number[] = [],
  ): Promise<{ status: number; json: Rec }> {
    const url = path.startsWith('http') ? path : `${base}${path}`
    const init: RequestInit = { method }
    if (body !== undefined) {
      init.headers = { 'content-type': 'application/json' }
      init.body = JSON.stringify(body)
    }
    const response = await http.request(url, init, ctx)
    if (response.ok) return { status: response.status, json: response.status === 204 ? {} : rec(await readJson(response)) }
    if (tolerate.includes(response.status)) return { status: response.status, json: {} }
    const label = safeLabel(rec(rec(await readJson(response)).error).code)
    if (response.status === 401 || response.status === 403) throw new GatewayError('E_DENIED', `graph refused ${method} (${label})`)
    throw new GatewayError('E_UNSUPPORTED', `graph ${method} failed (status ${response.status}, ${label})`)
  }

  async function identity(ctx: ConnectorContext) {
    const cached = identities.get(ctx.credentialRef)
    if (cached) return cached
    const me = (await call('GET', '/me?$select=id', ctx)).json
    const org = arr((await call('GET', '/organization?$select=id,displayName', ctx)).json.value)[0] ?? {}
    const value = { me: str(me.id), tenant: str(org.id), tenantName: str(org.displayName) || 'Microsoft 365 tenant' }
    identities.set(ctx.credentialRef, value)
    return value
  }

  async function userTarget(input: string, who: string, ctx: ConnectorContext): Promise<ResolvedTarget> {
    const id = await identity(ctx)
    const found = await call('GET', `/users/${segment(who)}?$select=id,displayName,userType`, ctx, undefined, [404])
    if (found.status === 404) {
      // Not in this tenant: a B2B or federated address. Treated as external; the send may still fail.
      return { input, id: who, display_name: cleanChatText(who, 100), workspace: 'another tenant', external: true }
    }
    const guest = str(found.json.userType).toLowerCase() === 'guest'
    return {
      input,
      id: str(found.json.id) || who,
      display_name: cleanChatText(str(found.json.displayName) || who, 100),
      workspace: guest ? `${id.tenantName} (guest)` : id.tenantName,
      external: guest,
    }
  }

  async function chatTarget(input: string, chat: string, ctx: ConnectorContext): Promise<ResolvedTarget> {
    const id = await identity(ctx)
    const info = (await call('GET', `/chats/${segment(chat)}?$expand=members`, ctx)).json
    const members = arr(info.members)
    const external = members.some(
      (m) => (str(m.tenantId) !== '' && str(m.tenantId) !== id.tenant) || arr(m.roles as unknown).length > 0 && (m.roles as unknown[]).includes('guest'),
    )
    const names = members.map((m) => str(m.displayName)).filter(Boolean).slice(0, 4).join(', ')
    return {
      input,
      id: chat,
      display_name: cleanChatText(str(info.topic) || names || chat, 100),
      workspace: external ? `${id.tenantName} (external tenant)` : id.tenantName,
      external,
    }
  }

  async function channelTarget(input: string, team: string, channel: string, ctx: ConnectorContext): Promise<ResolvedTarget> {
    const id = await identity(ctx)
    const teamInfo = (await call('GET', `/teams/${segment(team)}?$select=displayName`, ctx)).json
    const info = (await call('GET', `/teams/${segment(team)}/channels/${segment(channel)}?$select=displayName,membershipType`, ctx)).json
    // A shared channel can include people from other tenants, so it is treated as external.
    const shared = str(info.membershipType) === 'shared'
    const teamName = cleanChatText(str(teamInfo.displayName) || id.tenantName, 100)
    return {
      input,
      id: `${team}/${channel}`,
      display_name: cleanChatText(`${teamName} / ${str(info.displayName) || channel}`, 100),
      workspace: shared ? `${id.tenantName} (shared channel)` : id.tenantName,
      external: shared,
    }
  }

  async function findByName(path: string, name: string, ctx: ConnectorContext): Promise<string> {
    const out = await call('GET', path, ctx)
    const hits = arr(out.json.value).filter((x) => str(x.displayName).toLowerCase() === name.toLowerCase())
    if (hits.length === 0) throw new GatewayError('E_UNSUPPORTED', 'no team or channel matches the recipient')
    if (hits.length > 1) throw new GatewayError('E_UNSUPPORTED', 'recipient matches more than one entry; use an id')
    return str(hits[0]!.id)
  }

  /** Forms: `chat:<id>`, `channel:<teamId>/<channelId>`, `<Team name>/<Channel name>`, `user:<id|address>`, or an address. */
  async function resolveOne(input: string, ctx: ConnectorContext): Promise<ResolvedTarget & { place?: Place }> {
    const t = input.trim()
    if (t.startsWith('chat:')) {
      const chat = t.slice(5)
      return { ...(await chatTarget(input, chat, ctx)), place: { kind: 'chat', chat } }
    }
    if (t.startsWith('user:') || (t.includes('@') && !t.includes('/') && !t.startsWith('19:'))) {
      return userTarget(input, t.replace(/^user:/, ''), ctx)
    }
    let team: string
    let channel: string
    if (t.startsWith('channel:') && t.includes('/')) {
      ;[team, channel] = t.slice(8).split('/', 2) as [string, string]
    } else if (t.includes('/')) {
      const [teamName, channelName] = t.split('/', 2) as [string, string]
      team = await findByName('/me/joinedTeams', teamName.trim(), ctx)
      channel = await findByName(`/teams/${segment(team)}/channels`, channelName.replace(/^#/, '').trim(), ctx)
    } else {
      throw new GatewayError('E_UNSUPPORTED', 'recipient must be chat:<id>, channel:<team>/<channel>, Team/Channel, or an address')
    }
    return { ...(await channelTarget(input, team, channel, ctx)), place: { kind: 'channel', team, channel } }
  }

  function summarize(m: Rec, place: Place, parent?: string): SearchHit {
    const from = rec(rec(m.from).user)
    const id = parent ? messageId(place, parent, str(m.id)) : messageId(place, str(m.id))
    return {
      id,
      from: cleanChatText(str(from.displayName), 100) || undefined,
      snippet: cleanChatText(rec(m.body).content),
      ...(place.kind === 'channel' ? { thread_id: messageId(place, parent ?? str(m.id)) } : {}),
    }
  }

  function carriesClientId(m: Rec, clientId: string): boolean {
    return str(rec(m.body).content).includes(`${MARKER}="${escapeHtml(clientId)}"`)
  }

  async function scanFor(place: Place, clientId: string, ctx: ConnectorContext): Promise<string | null> {
    const list = arr((await call('GET', `${messagesPath(place)}?$top=${SCAN_MESSAGES}`, ctx)).json.value)
    const direct = list.find((m) => carriesClientId(m, clientId))
    if (direct) return messageId(place, str(direct.id))
    if (place.kind === 'channel') {
      // Channel replies are not in the channel feed.
      for (const parent of list.slice(0, SCAN_REPLY_PARENTS)) {
        const replies = arr((await call('GET', `${messagesPath(place)}/${segment(str(parent.id))}/replies?$top=${SCAN_MESSAGES}`, ctx)).json.value)
        const reply = replies.find((m) => carriesClientId(m, clientId))
        if (reply) return messageId(place, str(parent.id), str(reply.id))
      }
    }
    return null
  }

  function statusFrom(json: Rec): PresenceState {
    const sm = rec(json.statusMessage)
    const expiry = rec(sm.expiryDateTime)
    const text = str(rec(sm.message).content)
    const when = str(expiry.dateTime) ? Date.parse(`${str(expiry.dateTime).replace(/Z?$/, 'Z')}`) : NaN
    return {
      status_text: cleanChatText(text, 100),
      status_emoji: '',
      expires_at: Number.isNaN(when) ? null : Math.floor(when / 1000),
      availability: null,
    }
  }

  return {
    id: options.id ?? 'teams',
    provider: options.provider ?? 'teams',
    untrustedSource: 'chat',

    async resolveTargets(request, ctx) {
      const out: ResolvedTarget[] = []
      for (const recipient of request.recipients) {
        const { place: _place, ...target } = await resolveOne(recipient, ctx)
        out.push(target)
      }
      return out
    },

    async send(request, ctx) {
      if (request.recipients.length !== 1) throw new GatewayError('E_UNSUPPORTED', 'teams sends to exactly one chat, channel or user')
      const resolved = await resolveOne(request.recipients[0]!, ctx)
      let place = resolved.place
      if (!place) {
        // One-to-one: the create call returns the existing chat when there is one.
        const id = await identity(ctx)
        const chat = await call('POST', '/chats', ctx, {
          chatType: 'oneOnOne',
          members: ['owner', 'owner'].map((roles, i) => ({
            '@odata.type': '#microsoft.graph.aadUserConversationMember',
            roles: [roles],
            'user@odata.bind': `${base}/users('${i === 0 ? id.me : resolved.id}')`,
          })),
        })
        place = { kind: 'chat', chat: str(chat.json.id) }
      }
      let path = messagesPath(place)
      let thread: string | undefined
      if (request.thread_id) {
        const parsed = parseMessageId(request.thread_id)
        if (place.kind !== 'channel' || parsed.place.kind !== 'channel' || parsed.place.team !== place.team || parsed.place.channel !== place.channel) {
          throw new GatewayError('E_DENIED', 'thread does not belong to the recipient (teams threads exist in channels only)')
        }
        thread = parsed.ids[0]!
        path = `${path}/${segment(thread)}/replies`
      }
      const marker = request.client_id ? `<span ${MARKER}="${escapeHtml(request.client_id)}"></span>` : ''
      const html = `${escapeHtml(request.body).replace(/\r?\n/g, '<br>')}${marker}`
      const posted = (await call('POST', path, ctx, { body: { contentType: 'html', content: html } })).json
      const sentId = str(posted.id)
      if (!sentId) throw new GatewayError('E_UNSUPPORTED', 'graph did not return a message id')
      return {
        message_id: thread ? messageId(place, thread, sentId) : messageId(place, sentId),
        thread_id: place.kind === 'channel' ? messageId(place, thread ?? sentId) : undefined,
      }
    },

    async search(request, ctx) {
      const out = (
        await call('POST', '/search/query', ctx, {
          requests: [{ entityTypes: ['chatMessage'], query: { queryString: request.query }, from: 0, size: request.limit }],
        })
      ).json
      const hits: SearchHit[] = []
      const container = arr(rec(arr(out.value)[0]).hitsContainers)[0]
      for (const hit of arr(rec(container).hits)) {
        const resource = rec(hit.resource)
        const channelIdentity = rec(resource.channelIdentity)
        const place: Place | null = str(channelIdentity.channelId)
          ? { kind: 'channel', team: str(channelIdentity.teamId), channel: str(channelIdentity.channelId) }
          : str(resource.chatId)
            ? { kind: 'chat', chat: str(resource.chatId) }
            : null
        if (!place || !str(resource.id)) continue
        const item = summarize(resource, place)
        hits.push({ ...item, snippet: cleanChatText(str(hit.summary) || rec(resource.body).content) })
      }
      return hits.slice(0, request.limit)
    },

    async label() {
      throw new GatewayError('E_UNSUPPORTED', 'teams has no labels')
    },

    async react(request, ctx) {
      const { place, ids } = parseMessageId(request.message_id)
      const id = await identity(ctx)
      let path = `${messagesPath(place)}/${segment(ids[0]!)}`
      if (ids[1]) path += `/replies/${segment(ids[1])}`
      const current = (await call('GET', path, ctx)).json
      const has = arr(current.reactions).some(
        (r) => str(r.reactionType) === request.reaction && str(rec(rec(r.user).user).id) === id.me,
      )
      if (request.remove ? !has : has) return { applied: false }
      await call('POST', `${path}/${request.remove ? 'unsetReaction' : 'setReaction'}`, ctx, { reactionType: request.reaction })
      return { applied: true }
    },

    async status(_request, ctx) {
      const me = (await call('GET', '/me?$select=displayName', ctx)).json
      return { connected: true, scopes: [], detail: cleanChatText(str(me.displayName), 100) }
    },

    async getPresence(_request, ctx) {
      return statusFrom((await call('GET', '/me/presence', ctx)).json)
    },

    async setPresence(request: PresenceRequest, ctx) {
      if (request.availability === 'auto') {
        await call('POST', '/me/presence/clearUserPreferredPresence', ctx, {})
      } else if (request.availability !== null) {
        const mapped = AVAILABILITY[request.availability]!
        const seconds = request.expires_at === null ? null : Math.max(60, Math.ceil(request.expires_at - now() / 1000))
        await call('POST', '/me/presence/setUserPreferredPresence', ctx, {
          ...mapped,
          ...(seconds === null ? {} : { expirationDuration: `PT${seconds}S` }),
        })
      }
      await call('POST', '/me/presence/setStatusMessage', ctx, {
        statusMessage: {
          message: { content: request.status_text, contentType: 'text' },
          ...(request.expires_at === null || request.status_text === ''
            ? {}
            : { expiryDateTime: { dateTime: new Date(request.expires_at * 1000).toISOString().replace('Z', ''), timeZone: 'UTC' } }),
        },
      })
    },

    async findByClientId(req, ctx) {
      const chats = arr((await call('GET', `/me/chats?$top=${SCAN_CONTAINERS}`, ctx)).json.value)
      for (const chat of chats) {
        const found = await scanFor({ kind: 'chat', chat: str(chat.id) }, req.client_id, ctx)
        if (found) return { id: found }
      }
      const teams = arr((await call('GET', '/me/joinedTeams?$top=10', ctx)).json.value).slice(0, 10)
      for (const team of teams) {
        const channels = arr((await call('GET', `/teams/${segment(str(team.id))}/channels?$top=10`, ctx)).json.value).slice(0, 10)
        for (const channel of channels) {
          const found = await scanFor({ kind: 'channel', team: str(team.id), channel: str(channel.id) }, req.client_id, ctx)
          if (found) return { id: found }
        }
      }
      return null
    },
  }
}
