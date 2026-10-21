/**
 * Phase-1 specialists (T-131). Browser, comms, and docs are T-231. Media is a
 * separate specialist in ARCHITECTURE §2, so `files` does not own `media.*`.
 *
 * The id prefix is the domain already used on capability ids (`native.*` is
 * the native-os server, ARCHITECTURE §7.1). A caller cannot pass a wider list:
 * an argument that added a domain would let one specialist see another's tools.
 */
import { z } from 'zod'

export const SPECIALIST_IDS = ['system', 'files', 'dev'] as const
export const SpecialistIdSchema = z.enum(SPECIALIST_IDS)
export type SpecialistId = z.infer<typeof SpecialistIdSchema>

export const SPECIALIST_DOMAINS: Readonly<Record<SpecialistId, readonly string[]>> = {
  system: ['native'],
  files: ['files'],
  dev: ['dev'],
}

const CAPABILITY_ID = /^[a-z][a-z0-9]*(\.[a-z][a-z0-9_]*)+$/

export function capabilityDomain(id: string): string | undefined {
  if (!CAPABILITY_ID.test(id)) return undefined
  const head = id.split('.')[0]
  return head === undefined || head.length === 0 ? undefined : head
}

export function specialistOwns(id: SpecialistId, capabilityId: string): boolean {
  const domain = capabilityDomain(capabilityId)
  if (domain === undefined) return false
  return SPECIALIST_DOMAINS[id].includes(domain)
}
