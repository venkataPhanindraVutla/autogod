import type { ModelGateway } from '../gateway/index.js'
import { z } from 'zod'
import { RetrieverError } from './errors.js'

/** The embeddings API accepts an array input; one call per this many descriptions. */
export const EMBED_BATCH_SIZE = 100

/** A bad response might echo the description, so the raw value is never copied into the error. */
const VectorSchema = z.array(z.number().finite()).min(1)

function checkVectors(vectors: unknown, expected: number): number[][] {
  const parsed = z.array(VectorSchema).length(expected).safeParse(vectors)
  if (!parsed.success) throw new RetrieverError('E_UNSUPPORTED', 'embed output is not a numeric vector')
  return parsed.data
}

export async function embedText(gateway: ModelGateway, text: string, signal?: AbortSignal): Promise<number[]> {
  if (signal?.aborted) {
    throw new RetrieverError('E_TIMEOUT', 'aborted before the embedding call')
  }
  return checkVectors([await gateway.embed(text, { signal })], 1)[0] as number[]
}

/** Embeds one batch (at most EMBED_BATCH_SIZE) in a single gateway call. */
export async function embedBatch(gateway: ModelGateway, texts: string[], signal?: AbortSignal): Promise<number[][]> {
  if (signal?.aborted) {
    throw new RetrieverError('E_TIMEOUT', 'aborted before the embedding call')
  }
  return checkVectors(await gateway.embedMany(texts, { signal }), texts.length)
}
