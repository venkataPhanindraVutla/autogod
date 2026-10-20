/**
 * sqlite-vec is the index ARCHITECTURE §2 names. It is not a dependency of
 * this package yet, so callers inject a VectorStore. createMemoryVectorStore
 * is the in-process cosine index used until that adapter exists.
 */
export interface VectorRow {
  id: string
  vector: readonly number[]
}

export interface VectorHit {
  id: string
  score: number
}

export interface VectorStore {
  upsert(row: VectorRow): Promise<void>
  nearest(vector: readonly number[], limit: number): Promise<VectorHit[]>
}

function cosine(left: readonly number[], right: readonly number[]): number {
  let dot = 0
  let leftNorm = 0
  let rightNorm = 0
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i] ?? 0
    const b = right[i] ?? 0
    dot += a * b
    leftNorm += a * a
    rightNorm += b * b
  }
  if (leftNorm === 0 || rightNorm === 0) return 0
  return dot / Math.sqrt(leftNorm * rightNorm)
}

export function createMemoryVectorStore(): VectorStore {
  const rows = new Map<string, number[]>()
  let dimension: number | null = null

  return {
    async upsert(row) {
      if (row.vector.length === 0 || row.vector.some((value) => !Number.isFinite(value))) {
        throw new Error('vector is empty or non-finite')
      }
      if (dimension === null) dimension = row.vector.length
      if (row.vector.length !== dimension) {
        throw new Error('vector dimension mismatch')
      }
      rows.set(row.id, [...row.vector])
    },
    async nearest(vector, limit) {
      if (!Number.isInteger(limit) || limit < 1) return []
      if (dimension !== null && vector.length !== dimension) {
        throw new Error('vector dimension mismatch')
      }
      const hits: VectorHit[] = []
      for (const [id, stored] of rows) {
        hits.push({ id, score: cosine(stored, vector) })
      }
      hits.sort((left, right) => {
        if (left.score !== right.score) return right.score - left.score
        if (left.id < right.id) return -1
        if (left.id > right.id) return 1
        return 0
      })
      return hits.slice(0, limit)
    },
  }
}
