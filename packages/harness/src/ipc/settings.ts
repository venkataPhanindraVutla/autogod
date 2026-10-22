import { z } from 'zod'

/**
 * Accepts the provider key once. The key is write-only: the result carries no
 * part of it and the daemon never logs it. Voice cannot set it (a spoken key
 * would also reach a transcript), so only click and key are accepted.
 */
export const SettingsSetApiKeyParamsSchema = z.strictObject({
  key: z.string().trim().min(1).max(512),
  method: z.enum(['click', 'key']),
})
export const SettingsSetApiKeyResultSchema = z.strictObject({ stored: z.literal(true) })

export const SETTINGS_METHODS = {
  'settings.set_api_key': { params: SettingsSetApiKeyParamsSchema, result: SettingsSetApiKeyResultSchema },
} as const
