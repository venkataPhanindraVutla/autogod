import { z } from 'zod'

/** The only model names the rest of the harness may use. Resolved from config. */
export const MODEL_ALIASES = ['fast', 'reason', 'computer', 'voice', 'embed', 'transcribe'] as const
export const ModelAliasSchema = z.enum(MODEL_ALIASES)
export type ModelAlias = z.infer<typeof ModelAliasSchema>

/**
 * Realtime (voice) endpoints and session knobs. URLs live here, not in code, so a
 * provider path change is a config edit. The model itself is `aliases.voice`.
 */
export const RealtimeConfigSchema = z.object({
  /** POST mints an ephemeral client secret (held server side with the real key). */
  clientSecretsUrl: z.string().url().default('https://api.openai.com/v1/realtime/client_secrets'),
  /** POST of the browser SDP offer with the ephemeral secret; the UI calls this, never the harness. */
  callsUrl: z.string().url().default('https://api.openai.com/v1/realtime/calls'),
  /** Client secrets live at most this long (hard ceiling 60). */
  secretTtlSeconds: z.number().int().min(1).max(60).default(60),
  reasoningEffort: z.enum(['minimal', 'low', 'medium', 'high']).default('low'),
})
export type RealtimeConfig = z.infer<typeof RealtimeConfigSchema>

/** Embeddings endpoint. The Responses endpoint does not serve embedding models. */
export const EmbeddingsConfigSchema = z.object({
  url: z.string().url().default('https://api.openai.com/v1/embeddings'),
})
export type EmbeddingsConfig = z.infer<typeof EmbeddingsConfigSchema>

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
  embeddings: EmbeddingsConfigSchema.default(() => EmbeddingsConfigSchema.parse({})),
  realtime: RealtimeConfigSchema.default(() => RealtimeConfigSchema.parse({})),
  /** ADR-0014: exact model names to trust beyond the built-in families. */
  trustedModels: z.array(z.string().min(1)).default([]),
})
export type GatewayConfig = z.infer<typeof GatewayConfigSchema>

export function loadGatewayConfig(source: unknown): GatewayConfig {
  return GatewayConfigSchema.parse(source)
}
