/**
 * Harness events to at most one short spoken sentence per milestone. Routine
 * steps (plan, node start and finish) are silent. Recipients, paths, amounts,
 * errors and tier-3 text go through `renderUtterance`, so they are neutral
 * whatever the persona.
 */
import { renderUtterance, type RenderedUtterance, type UtteranceSegment } from '@omnis/persona-catalog'
import type { TaskEvent } from '../ipc/index.js'

export interface Narration {
  task_id: string
  utterance: RenderedUtterance
  /** A tier-2 read-back the user may approve by voice. */
  awaiting_voice_approval: boolean
  /** Node ids the read-back covers. */
  node_ids: string[]
}

export const TIER3_SENTENCE = 'This needs your approval on the confirm sheet. I cannot approve it by voice.'

function line(task_id: string, segments: UtteranceSegment[], extra: Partial<Narration> = {}): Narration {
  return { task_id, utterance: renderUtterance(segments), awaiting_voice_approval: false, node_ids: [], ...extra }
}

/**
 * `speakReply` is for dictation, where nothing else speaks: the finished task's answer is read out. In voice mode the
 * front-of-house model answers in its own words, so narration only says "Done." and the reply is not heard twice.
 */
export function narrate(event: TaskEvent, options: { speakReply?: boolean } = {}): Narration | null {
  switch (event.type) {
    case 'task.needs_confirmation': {
      const p = event.payload
      if (p.tier >= 3 || !p.voice_can_approve || p.taint_sources.length > 0) {
        return line(p.task_id, [
          { kind: 'confirmation_tier3', text: `${TIER3_SENTENCE} ${p.readback}` },
        ])
      }
      return line(
        p.task_id,
        [
          { kind: 'plain', text: 'Please confirm:' },
          { kind: 'path', text: p.readback },
        ],
        { awaiting_voice_approval: true, node_ids: [p.node_id] },
      )
    }
    case 'task.needs_input':
      return line(event.payload.task_id, [{ kind: 'plain', text: event.payload.question }])
    case 'task.needs_human':
      return line(event.payload.task_id, [{ kind: 'plain', text: 'I need you to take over for a moment.' }, { kind: 'error', text: event.payload.detail }])
    case 'task.finished':
      return line(event.payload.task_id, [{ kind: 'plain', text: (options.speakReply ? event.payload.reply : undefined) ?? 'Done.' }])
    case 'task.failed':
      return line(event.payload.task_id, [{ kind: 'plain', text: 'That did not work.' }, { kind: 'error', text: event.payload.reason }])
    case 'task.refused':
      return line(event.payload.task_id, [{ kind: 'error', text: event.payload.reason }])
    case 'task.aborted':
      return line(event.payload.task_id, [{ kind: 'plain', text: 'Stopped.' }])
    default:
      return null
  }
}
