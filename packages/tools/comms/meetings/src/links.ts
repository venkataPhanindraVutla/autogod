export type Provider = 'zoom' | 'teams' | 'meet'

export interface ParsedLink {
  provider: Provider
  host: string
  /** What the opener receives: a native scheme for Zoom and Teams, the https URL for Meet. */
  openUrl: string
}

const MAX_LINK = 2048
// Hosts are matched exactly or as a real subdomain, so "evilzoom.us" and "zoom.us.evil.test" fail.
function hostIs(host: string, root: string): boolean {
  return host === root || host.endsWith(`.${root}`)
}

/**
 * Only https links on the three known host families are accepted. Anything
 * else returns null and the caller reports E_DENIED. The link may come from
 * untrusted content; the harness taint gate (tier 2) decides whether the user
 * must confirm, this function only decides whether it is a meeting link at all.
 */
export function parseMeetingLink(raw: string): ParsedLink | null {
  if (raw.length > MAX_LINK) return null
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.port !== '') return null
  const host = url.hostname.toLowerCase()

  if (hostIs(host, 'zoom.us') || hostIs(host, 'zoomgov.com')) {
    const match = /^\/j\/(\d{9,11})\/?$/.exec(url.pathname)
    if (!match) return null
    const pwd = url.searchParams.get('pwd')
    if (pwd !== null && !/^[A-Za-z0-9._-]{1,128}$/.test(pwd)) return null
    const query = pwd === null ? '' : `&pwd=${pwd}`
    return { provider: 'zoom', host, openUrl: `zoommtg://${host}/join?action=join&confno=${match[1]}${query}` }
  }

  if (host === 'teams.microsoft.com' || host === 'teams.live.com') {
    const ok = host === 'teams.live.com' ? url.pathname.startsWith('/meet/') : url.pathname.startsWith('/l/meetup-join/')
    if (!ok) return null
    return { provider: 'teams', host, openUrl: `msteams://${host}${url.pathname}${url.search}` }
  }

  if (host === 'meet.google.com') {
    if (!/^\/[a-z]{3}-[a-z]{4}-[a-z]{3}\/?$/.test(url.pathname)) return null
    return { provider: 'meet', host, openUrl: `https://${host}${url.pathname}` }
  }
  return null
}
