/**
 * Voice front-of-house IPC (T-301). The UI mints a Realtime session with
 * `voice.session` and relays the model's tool calls with `voice.tool_call`.
 * Only this file and the voice folder may name a persona; the task API's
 * strict schemas still reject one (AGENTS.md rule 7).
 */
import { z } from 'zod'
import { TaskIdSchema, TaskStateSchema } from './task-base.js'

/** The three tools the model sees. `approve` is the UI's relay of the user's spoken yes, never a model tool. */
export const VOICE_MODEL_TOOLS = ['delegate', 'status', 'cancel'] as const

export const VoicePersonaContextSchema = z.strictObject({
  persona_id: z.string().min(1).max(40).optional(),
  custom_style: z.string().max(300).optional(),
  speed: z.number().min(0.5).max(1.5).optional(),
  keep_professional: z.boolean().optional(),
  nearby_behavior: z.enum(['whisper', 'text_only']).optional(),
  profile: z.enum(['work', 'personal']).optional(),
  screen_sharing: z.boolean().optional(),
  active_call: z.boolean().optional(),
  people_nearby: z.boolean().optional(),
  meeting_app_active: z.boolean().optional(),
  headphones: z.boolean().optional(),
  hour: z.number().int().min(0).max(23).optional(),
})
export type VoicePersonaContext = z.infer<typeof VoicePersonaContextSchema>

export const VoiceSessionParamsSchema = z.strictObject({
  persona_context: VoicePersonaContextSchema.default({}),
  /** The live session being reconfigured. Absent for the first session. */
  previous_session_id: z.string().min(1).max(100).optional(),
  /** Whether the live session has already produced audio. A base voice cannot change after that. */
  audio_produced: z.boolean().default(true),
})

const SessionUpdateSchema = z.strictObject({
  type: z.literal('session.update'),
  session: z.strictObject({
    type: z.literal('realtime'),
    instructions: z.string(),
    audio: z.strictObject({
      output: z.strictObject({ speed: z.number(), voice: z.string().optional() }),
    }),
  }),
})

const SessionBase = {
  session_id: z.string().min(1).max(100),
  mode: z.enum(['voice', 'whisper']),
  voice: z.string().max(100),
  volume: z.number().min(0).max(1),
}

export const VoiceSessionResultSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('new'),
    ...SessionBase,
    client_secret: z.string().min(1).max(2000),
    expires_at: z.number(),
    calls_url: z.string().url(),
    /** Voice-delegated tasks still running; carried into the new session's instructions. */
    open_task_ids: z.array(TaskIdSchema).max(50),
    replaces: z.string().max(100).nullable(),
  }),
  z.strictObject({
    action: z.literal('update'),
    ...SessionBase,
    /** Send as-is on the data channel. */
    session_update: SessionUpdateSchema,
  }),
])
export type VoiceSessionResult = z.infer<typeof VoiceSessionResultSchema>

export const VoiceToolCallParamsSchema = z.discriminatedUnion('tool', [
  z.strictObject({ tool: z.literal('delegate'), task_text: z.string().trim().min(1).max(8000) }),
  z.strictObject({ tool: z.literal('status'), task_id: TaskIdSchema }),
  /** Omitted `task_id` (a spoken "stop") cancels the current voice task. */
  z.strictObject({ tool: z.literal('cancel'), task_id: TaskIdSchema.optional() }),
  z.strictObject({
    tool: z.literal('approve'),
    task_id: TaskIdSchema.optional(),
    /** What the user said, from input transcription. */
    transcript: z.string().trim().min(1).max(300),
  }),
])
export type VoiceToolCallParams = z.infer<typeof VoiceToolCallParamsSchema>

export const VoiceToolCallResultSchema = z.strictObject({
  ok: z.boolean(),
  code: z.enum(['E_DENIED', 'E_UNSUPPORTED', 'E_TIMEOUT', 'E_PARTIAL']).nullable(),
  /** One short sentence for the model to speak or act on. */
  message: z.string().max(300),
  task_id: TaskIdSchema.nullable(),
  state: TaskStateSchema.nullable(),
})
export type VoiceToolCallResult = z.infer<typeof VoiceToolCallResultSchema>

/** Stream event: one short spoken line for a milestone. */
export const VoiceNarrationPayloadSchema = z.strictObject({
  task_id: TaskIdSchema,
  segments: z.array(z.strictObject({ kind: z.string().max(40), text: z.string().max(2200), register: z.enum(['neutral', 'persona']) })).max(10),
  /** Set when the line is a tier-2 read-back the user may approve by voice. */
  awaiting_voice_approval: z.boolean(),
})
export type VoiceNarrationPayload = z.infer<typeof VoiceNarrationPayloadSchema>

/** Local voice (ADR-0009): the helper listens and speaks, the daemon decides what to say. */
export const LOCAL_STT_ENGINES = ['apple', 'parakeet'] as const
export const LOCAL_STRATEGY_NAMES = ['designed', 'instruct', 'kokoro', 'native'] as const

export const VoiceLocalSettingsSchema = z.strictObject({
  stt_engine: z.enum(LOCAL_STT_ENGINES).optional(),
  /** A native voice id from the helper's `voices.native`; empty means the system default. */
  native_voice: z.string().max(200).optional(),
  strategy: z.enum(LOCAL_STRATEGY_NAMES).optional(),
})

export type VoiceLocalSettings = z.infer<typeof VoiceLocalSettingsSchema>

export const VoiceLocalConfigParamsSchema = z.strictObject({
  persona_context: VoicePersonaContextSchema.default({}),
  /** The user's local-voice preferences from Settings; the UI owns them. */
  settings: VoiceLocalSettingsSchema.default({}),
})

export const HelperPersonaSchema = z.strictObject({
  id: z.string().min(1).max(40),
  strategy: z.enum(LOCAL_STRATEGY_NAMES),
  ref_voice: z.string().max(1000).optional(),
  instruct: z.string().max(400).optional(),
  kokoro_voice: z.string().max(60).optional(),
  speed: z.number().min(0.25).max(1.5),
})

export const VoiceLocalConfigResultSchema = z.strictObject({
  mode: z.enum(['voice', 'whisper']),
  glossary: z.array(z.string().max(60)).max(200),
  stt_engine: z.enum(LOCAL_STT_ENGINES),
  native_voice: z.string().max(200),
  persona: HelperPersonaSchema,
  /** For `persona.prepare`, and a hash that tells the UI whether its prepared clip is still current. */
  design_prompt: z.string().max(400),
  design_prompt_hash: z.string().max(64),
})
export type VoiceLocalConfigResult = z.infer<typeof VoiceLocalConfigResultSchema>

const SegmentSchema = z.strictObject({
  kind: z.string().max(40),
  text: z.string().max(2200),
  register: z.enum(['neutral', 'persona']),
})

export const VoiceTurnParamsSchema = z.strictObject({
  conversation_id: z.string().min(1).max(100),
  transcript: z.string().trim().min(1).max(2000),
  persona_context: VoicePersonaContextSchema.default({}),
})

export const VoiceTurnResultSchema = z.strictObject({ segments: z.array(SegmentSchema).max(20) })
export type VoiceTurnResult = z.infer<typeof VoiceTurnResultSchema>

/** Drops a conversation's in-memory history. */
export const VoiceCloseParamsSchema = z.strictObject({ conversation_id: z.string().min(1).max(100) })
export const VoiceCloseResultSchema = z.strictObject({ closed: z.boolean() })
