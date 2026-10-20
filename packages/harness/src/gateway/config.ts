import { z } from 'zod'

/** The only model names the rest of the harness may use. Resolved from config. */
export const MODEL_ALIASES = ['fast', 'reason', 'computer', 'voice', 'embed', 'transcribe'] as const
export const ModelAliasSchema = z.enum(MODEL_ALIASES)
export type ModelAlias = z.infer<typeof ModelAliasSchema>

export const GatewayConfigSchema = z.object({
  aliases: z.object({
    fast: z.string().min(1),
    reason: z.string().min(1),
    computer: z.string().min(1),
    voice: z.string().min(1),
    embed: z.string().min(1),
    transcribe: z.string().min(1),
  }),
  budget: z.object({
    maxTotalTokens: z.number().int().positive(),
  }),
  retry: z
    .object({
      maxAttempts: z.number().int().min(1).max(8),
      backoffMs: z.number().int().nonnegative(),
    })
    .default({ maxAttempts: 3, backoffMs: 0 }),
})
export type GatewayConfig = z.infer<typeof GatewayConfigSchema>

export function loadGatewayConfig(source: unknown): GatewayConfig {
  return GatewayConfigSchema.parse(source)
}
