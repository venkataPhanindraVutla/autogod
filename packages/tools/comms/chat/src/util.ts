import { GatewayError, isSecureEndpoint } from '@omnis/comms-gateway'

export type Rec = Record<string, unknown>

export function rec(value: unknown): Rec {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Rec) : {}
}
export function arr(value: unknown): Rec[] {
  return Array.isArray(value) ? value.map(rec) : []
}
export function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

export function checkedBase(url: string, what: string): string {
  if (!isSecureEndpoint(url)) throw new GatewayError('E_UNSUPPORTED', `${what} endpoint must be https (or loopback http)`)
  return url.replace(/\/+$/, '')
}

/** Message ids carry their container so a reaction or reply needs no second lookup: `<container>:<message>`. */
export function splitId(id: string, what: string): [string, string] {
  const cut = id.indexOf(':')
  if (cut < 1 || cut === id.length - 1) throw new GatewayError('E_UNSUPPORTED', `${what} id is malformed`)
  return [id.slice(0, cut), id.slice(cut + 1)]
}
