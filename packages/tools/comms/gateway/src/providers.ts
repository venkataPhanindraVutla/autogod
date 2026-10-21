import { z } from 'zod'
import { GatewayError } from './errors.js'

/** Hyphen is reserved: `{{cred:<provider>-<account>}}` splits at the first one. */
export const ProviderIdSchema = z.string().regex(/^[a-z][a-z0-9_]{0,31}$/)
export const AccountSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/)

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]'])

/** Endpoints must be https; plain http is only for a loopback fake. */
export function isSecureEndpoint(value: string): boolean {
  try {
    const url = new URL(value)
    return url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK.has(url.hostname))
  } catch {
    return false
  }
}

const endpoint = z.string().refine(isSecureEndpoint, 'endpoint must be https (or loopback http)')

/**
 * A provider is data: endpoints and scopes, no code. Adding Gmail or Slack
 * in T-211/T-212 is one `ProviderSchema` value plus a connector.
 */
export const ProviderSchema = z.object({
  id: ProviderIdSchema,
  display_name: z.string().min(1),
  authorization_endpoint: endpoint,
  token_endpoint: endpoint,
  revocation_endpoint: endpoint.optional(),
  client_id: z.string().min(1),
  /** Name of the secure-store entry holding a client secret, for providers that require one. */
  client_secret_cred: z.string().min(1).optional(),
  scopes: z.array(z.string().min(1)).min(1),
  scope_separator: z.string().min(1).default(' '),
  /** Key holding the grant inside the token response, e.g. Slack's `authed_user`. Absent means the top level. */
  token_path: z.string().regex(/^[a-z_]{1,32}$/).optional(),
  extra_authorization_params: z.record(z.string(), z.string()).default({}),
})
export type Provider = z.infer<typeof ProviderSchema>
export type ProviderInput = z.input<typeof ProviderSchema>

export interface ProviderRegistry {
  register(provider: ProviderInput): Provider
  get(id: string): Provider
  list(): Provider[]
}

export function createProviderRegistry(initial: readonly ProviderInput[] = []): ProviderRegistry {
  const providers = new Map<string, Provider>()
  const registry: ProviderRegistry = {
    register(input) {
      const parsed = ProviderSchema.safeParse(input)
      if (!parsed.success) {
        throw new GatewayError('E_UNSUPPORTED', 'provider declaration is invalid')
      }
      if (providers.has(parsed.data.id)) {
        throw new GatewayError('E_UNSUPPORTED', `provider ${parsed.data.id} is already registered`)
      }
      providers.set(parsed.data.id, parsed.data)
      return parsed.data
    },
    get(id) {
      const provider = providers.get(id)
      if (!provider) throw new GatewayError('E_UNSUPPORTED', `unknown provider ${id}`)
      return provider
    },
    list: () => [...providers.values()],
  }
  for (const provider of initial) registry.register(provider)
  return registry
}
