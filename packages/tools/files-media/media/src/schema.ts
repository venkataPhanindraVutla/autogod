import { z } from './zod.js'
import { localPath } from '../../convert/src/schema.js'

export { localPath }

export const PLAYERS = ['music', 'spotify'] as const
export const PlayerSchema = z.enum(PLAYERS)
export type Player = z.infer<typeof PlayerSchema>

export const PlayerStateArgsSchema = z.strictObject({ player: PlayerSchema })

export const PlayerControlArgsSchema = z.discriminatedUnion('action', [
  z.strictObject({ player: PlayerSchema, action: z.literal('play') }),
  z.strictObject({ player: PlayerSchema, action: z.literal('pause') }),
  z.strictObject({ player: PlayerSchema, action: z.literal('next') }),
  z.strictObject({ player: PlayerSchema, action: z.literal('previous') }),
  z.strictObject({ player: PlayerSchema, action: z.literal('seek'), position_seconds: z.number().min(0).max(86_400) }),
  z.strictObject({ player: PlayerSchema, action: z.literal('volume'), volume: z.number().int().min(0).max(100) }),
])
export type PlayerControlArgs = z.infer<typeof PlayerControlArgsSchema>

const dimension = z.number().int().positive().max(20_000)
const offset = z.number().int().min(0).max(20_000)

export const ImageOpSchema = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('crop'), width: dimension, height: dimension, x: offset.optional(), y: offset.optional() }),
  z.strictObject({ op: z.literal('rotate'), degrees: z.union([z.literal(90), z.literal(180), z.literal(270)]) }),
  z.strictObject({ op: z.literal('resize'), width: dimension.optional(), height: dimension.optional(), fit: z.enum(['contain', 'force']).optional() }),
  z.strictObject({ op: z.literal('flip'), direction: z.enum(['horizontal', 'vertical']) }),
  z.strictObject({ op: z.literal('filter'), filter: z.enum(['grayscale']) }),
])
export type ImageOp = z.infer<typeof ImageOpSchema>

export const IMAGE_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.tif', '.tiff', '.bmp', '.gif'] as const

export const ImageEditArgsSchema = z.strictObject({
  source: localPath,
  /** Default: `<name>-edited<ext>` next to the source, numbered when taken. */
  dest: localPath.optional(),
  operations: z.array(ImageOpSchema).min(1).max(8),
  overwrite: z.boolean().optional(),
})
export type ImageEditArgs = z.infer<typeof ImageEditArgsSchema>

export const RemoveBackgroundArgsSchema = z.strictObject({
  source: localPath,
  /** Default: `<name>-cutout.png` next to the source. Always PNG: JPEG has no alpha channel. */
  dest: localPath.optional(),
  overwrite: z.boolean().optional(),
})
export type RemoveBackgroundArgs = z.infer<typeof RemoveBackgroundArgsSchema>

export const CaptureArgsSchema = z
  .strictObject({
    mode: z.enum(['full', 'window', 'region']),
    target: z.enum(['file', 'clipboard']),
    dest: localPath.optional(),
    window_id: z.number().int().positive().max(2_147_483_647).optional(),
    region: z
      .strictObject({ x: offset, y: offset, width: dimension, height: dimension })
      .optional(),
  })
  .superRefine((args, ctx) => {
    if (args.mode === 'window' && args.window_id === undefined) {
      ctx.addIssue({ code: 'custom', message: 'window capture needs window_id', path: ['window_id'] })
    }
    if (args.mode !== 'window' && args.window_id !== undefined) {
      ctx.addIssue({ code: 'custom', message: 'window_id is only for window capture', path: ['window_id'] })
    }
    if (args.mode === 'region' && args.region === undefined) {
      ctx.addIssue({ code: 'custom', message: 'region capture needs a region', path: ['region'] })
    }
    if (args.mode !== 'region' && args.region !== undefined) {
      ctx.addIssue({ code: 'custom', message: 'region is only for region capture', path: ['region'] })
    }
    if (args.target === 'file' && args.dest === undefined) {
      ctx.addIssue({ code: 'custom', message: 'a file capture needs dest', path: ['dest'] })
    }
    if (args.target === 'clipboard' && args.dest !== undefined) {
      ctx.addIssue({ code: 'custom', message: 'a clipboard capture takes no dest', path: ['dest'] })
    }
  })
export type CaptureArgs = z.infer<typeof CaptureArgsSchema>

export const MAX_RECORD_SECONDS = 300

export const RecordArgsSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('start'),
    dest: localPath,
    duration_seconds: z.number().int().min(1).max(MAX_RECORD_SECONDS).default(60),
    /** Always unsupported in this rung (see README); accepted only so the refusal is explicit. */
    system_audio: z.boolean().optional(),
  }),
  z.strictObject({ action: z.literal('stop'), recording_id: z.string().min(1).max(64) }),
])
export type RecordArgs = z.infer<typeof RecordArgsSchema>
