import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { z } from 'zod'

/** One fixed sentence, played in every candidate voice. */
export const AUDITION_SENTENCE =
  'Hello, this is how I will sound when I read your updates and let you know what I am doing.'

export const FeedbackSchema = z.enum(['sounds_right', 'not_quite'])
export type Feedback = z.infer<typeof FeedbackSchema>

const EntrySchema = z.object({
  voice: z.string().min(1),
  persona_id: z.string().min(1).optional(),
  feedback: FeedbackSchema,
  at: z.string().min(1),
})
export type AuditionEntry = z.infer<typeof EntrySchema>
const FileSchema = z.object({ entries: z.array(EntrySchema) })

export const FEEDBACK_FILE = 'audition-feedback.json'

/** Local JSON store under the per-user runtime dir. No network. */
export function createAuditionStore(runtimeDir: string, now: () => Date = () => new Date()) {
  const file = path.join(runtimeDir, FEEDBACK_FILE)
  const read = (): AuditionEntry[] => {
    let text: string
    try {
      text = readFileSync(file, 'utf8')
    } catch {
      return []
    }
    const parsed = FileSchema.safeParse(JSON.parse(text))
    return parsed.success ? parsed.data.entries : []
  }
  return {
    file,
    list: read,
    record(input: { voice: string; persona_id?: string; feedback: Feedback }): AuditionEntry {
      const entry = EntrySchema.parse({ ...input, at: now().toISOString() })
      mkdirSync(runtimeDir, { recursive: true })
      const tmp = `${file}.tmp`
      writeFileSync(tmp, JSON.stringify({ entries: [...read(), entry] }, null, 2))
      renameSync(tmp, file)
      return entry
    },
  }
}
