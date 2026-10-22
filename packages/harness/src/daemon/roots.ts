/** `OMNIS_ROOTS` is a JSON array of absolute paths (ADR-0010 §2); a path-delimited string is not accepted. */
export function parseRoots(raw: string | undefined): string[] {
  if (raw === undefined || raw === '') return []
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error('OMNIS_ROOTS must be a JSON array of absolute paths')
  }
  if (!Array.isArray(parsed) || !parsed.every((root) => typeof root === 'string')) {
    throw new Error('OMNIS_ROOTS must be a JSON array of absolute paths')
  }
  return parsed as string[]
}
