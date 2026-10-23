/**
 * ADR-0012. Capabilities that can send data to another party. The harness owns
 * this list so a tool cannot opt out of it. Once a task has read untrusted
 * content, the executor holds every outbound node for a confirmation that names
 * the sources, whatever its arguments look like: a paraphrase defeats matching.
 */
const OUTBOUND = new Set([
  'comms.message.send',
  'comms.presence.set',
  'comms.meeting.join',
  'comms.meeting.share',
  'dev.http.request',
  'dev.git.push',
  'dev.git.pr_create',
  'dev.cloud.mutate',
  'browser.page.fill',
  'browser.page.upload',
  // Typed text can land in any app, a chat window included.
  'gui.ax.set_value',
  'gui.vision.type',
])

/** Domains of the first-party tool servers. A capability outside them is outbound until it is listed. */
const FIRST_PARTY = new Set(['browser', 'comms', 'dev', 'docs', 'files', 'gui', 'media', 'native', 'stub', 'util'])

export function isOutbound(capabilityId: string, args: Record<string, unknown>): boolean {
  if (OUTBOUND.has(capabilityId)) return true
  // The shell sandbox has no network unless the call asks for it.
  if (capabilityId === 'dev.shell.run') return args.network === true
  const domain = capabilityId.split('.')[0] ?? ''
  return !FIRST_PARTY.has(domain)
}
