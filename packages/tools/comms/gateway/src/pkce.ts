import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'

const b64url = (buffer: Buffer): string => buffer.toString('base64url')

/** RFC 7636: 32 random bytes give a 43-character verifier. */
export function createCodeVerifier(): string {
  return b64url(randomBytes(32))
}

export function codeChallengeS256(verifier: string): string {
  return b64url(createHash('sha256').update(verifier).digest())
}

export function createState(): string {
  return b64url(randomBytes(24))
}

export function statesMatch(expected: string, actual: string): boolean {
  const a = Buffer.from(expected)
  const b = Buffer.from(actual)
  return a.length === b.length && timingSafeEqual(a, b)
}
