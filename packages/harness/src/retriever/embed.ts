import type { ModelGateway } from '../gateway/index.js'
import { z } from 'zod'
import { RetrieverError } from './errors.js'

/** The only alias this folder may ask the gateway to resolve. */
const EMBED_ALIAS = 'embed'

/**
 * Gateway output is unknown. This is the retriever's boundary for the embed
 * alias: a numeric vector, nothing else. The raw output is not copied into
 * the error, because a bad response might echo the description.
 */
const EmbedOutputSchema = z.object({
  embedding: z.array(z.number()).min(1),
})

export async function embedText(
  gateway: ModelGateway,
  text: string,
  signal?: AbortSignal,
): Promise<number[]> {
  if (signal?.aborted) {
    throw new RetrieverError('E_TIMEOUT', 'aborted before the embedding call')
  }
  const completion = await gateway.complete(EMBED_ALIAS, { input: text }, { signal })
  const parsed = EmbedOutputSchema.safeParse(completion.output)
  if (!parsed.success || parsed.data.embedding.some((value) => !Number.isFinite(value))) {
    throw new RetrieverError('E_UNSUPPORTED', 'embed output is not a numeric vector')
  }
  return parsed.data.embedding
}
