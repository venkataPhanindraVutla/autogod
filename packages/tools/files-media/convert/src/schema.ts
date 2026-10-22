import { z } from './zod.js'

/**
 * A scheme or a leading dash is an instruction to ffmpeg and the document
 * tools, not a path. Local filesystem paths are the only accepted targets.
 */
export const localPath = z
  .string()
  .min(1)
  .refine(
    (value) =>
      !value.includes('\0') &&
      !value.includes('\n') &&
      !value.includes('\r') &&
      !value.startsWith('-') &&
      !/^[a-z][a-z0-9+.-]*:/i.test(value),
    'paths are local filesystem paths',
  )

export const DOC_FORMATS = ['docx', 'md', 'html', 'txt', 'pdf'] as const
export const DocFormatSchema = z.enum(DOC_FORMATS)
export type DocFormat = z.infer<typeof DocFormatSchema>

export const DocArgsSchema = z.strictObject({
  source: localPath,
  dest: localPath,
  from: DocFormatSchema,
  to: DocFormatSchema,
})
export type DocArgs = z.infer<typeof DocArgsSchema>

export const IMAGE_FORMATS = ['png', 'jpg', 'jpeg', 'webp', 'svg', 'tiff', 'bmp'] as const
export const ImageFormatSchema = z.enum(IMAGE_FORMATS)
export type ImageFormat = z.infer<typeof ImageFormatSchema>

export const ImageArgsSchema = z.strictObject({
  source: localPath,
  dest: localPath,
  from: ImageFormatSchema,
  to: ImageFormatSchema,
  resize: z
    .strictObject({
      width: z.number().int().positive().max(16384),
      height: z.number().int().positive().max(16384),
      fit: z.enum(['contain', 'force']),
    })
    .optional(),
  quality: z.number().int().min(1).max(100).optional(),
  lossless: z.boolean().optional(),
})
export type ImageArgs = z.infer<typeof ImageArgsSchema>

export const VIDEO_CODECS = ['libx264', 'libx265', 'libvpx-vp9', 'h264_videotoolbox'] as const
export const AUDIO_CODECS = ['aac', 'libmp3lame', 'pcm_s16le', 'libopus'] as const
export const CONTAINERS = ['mp4', 'mov', 'avi', 'mkv', 'webm', 'mp3', 'wav', 'aac'] as const

const seconds = z.number().min(0).max(86_400)

export const TrimSchema = z
  .strictObject({
    start_s: seconds,
    duration_s: seconds.positive().optional(),
    end_s: seconds.positive().optional(),
  })
  .refine((trim) => (trim.duration_s === undefined) !== (trim.end_s === undefined), 'set exactly one of duration_s or end_s')
  .refine((trim) => trim.end_s === undefined || trim.end_s > trim.start_s, 'end_s must be after start_s')

export const AudioSchema = z.union([
  z.strictObject({ replace_with: localPath }),
  z.strictObject({ mix_with: localPath, gain_db: z.number().min(-60).max(20) }),
])

export const FadeSchema = z
  .strictObject({ in_s: z.number().positive().max(60).optional(), out_s: z.number().positive().max(60).optional() })
  .refine((fade) => fade.in_s !== undefined || fade.out_s !== undefined, 'set in_s or out_s')

export type AvTrim = z.infer<typeof TrimSchema>
export type AvAudio = z.infer<typeof AudioSchema>

export function trimDuration(trim: AvTrim): number {
  return trim.duration_s ?? (trim.end_s as number) - trim.start_s
}

export const AvArgsSchema = z
  .strictObject({
    source: localPath,
    dest: localPath,
    from: z.enum(['mov', 'mp4', 'avi', 'mkv', 'webm']),
    mode: z.enum(['transcode', 'extract_audio']),
    container: z.enum(CONTAINERS),
    video_codec: z.enum(VIDEO_CODECS).optional(),
    audio_codec: z.enum(AUDIO_CODECS).optional(),
    video_bitrate_kbps: z.number().int().positive().max(200_000).optional(),
    audio_bitrate_kbps: z.number().int().positive().max(2_048).optional(),
    fps: z.number().int().positive().max(480).optional(),
    width: z.number().int().positive().max(16384).optional(),
    height: z.number().int().positive().max(16384).optional(),
    hwaccel: z.enum(['videotoolbox']).optional(),
    trim: TrimSchema.optional(),
    audio: AudioSchema.optional(),
    fade: FadeSchema.optional(),
  })
  .superRefine((args, ctx) => {
    if (args.mode === 'extract_audio' && (args.trim || args.audio || args.fade)) {
      ctx.addIssue({ code: 'custom', message: 'trim, audio and fade apply to transcode only', path: ['mode'] })
    }
    if (args.fade?.out_s !== undefined) {
      if (!args.trim) {
        ctx.addIssue({ code: 'custom', message: 'a fade-out needs trim so the end is known', path: ['fade'] })
      } else if (args.fade.out_s > trimDuration(args.trim)) {
        ctx.addIssue({ code: 'custom', message: 'fade out is longer than the clip', path: ['fade'] })
      }
    }
    if ((args.width === undefined) !== (args.height === undefined)) {
      ctx.addIssue({ code: 'custom', message: 'width and height are set together', path: ['width'] })
    }
    if (args.video_codec === 'h264_videotoolbox' && args.hwaccel !== 'videotoolbox') {
      ctx.addIssue({
        code: 'custom',
        message: 'h264_videotoolbox requires hwaccel videotoolbox',
        path: ['video_codec'],
      })
    }
    if (args.mode === 'extract_audio') {
      if (!['mp3', 'wav', 'aac'].includes(args.container)) {
        ctx.addIssue({ code: 'custom', message: 'audio extraction uses mp3, wav, or aac', path: ['container'] })
      }
      if (args.video_codec || args.fps || args.width || args.height || args.video_bitrate_kbps) {
        ctx.addIssue({ code: 'custom', message: 'audio extraction does not take video settings', path: ['mode'] })
      }
      if (!args.audio_codec) {
        ctx.addIssue({ code: 'custom', message: 'audio extraction requires an audio codec', path: ['audio_codec'] })
      }
      return
    }
    if (!['mp4', 'mov', 'avi', 'mkv', 'webm'].includes(args.container)) {
      ctx.addIssue({ code: 'custom', message: 'transcode uses a video container', path: ['container'] })
    }
    if (!args.video_codec) {
      ctx.addIssue({ code: 'custom', message: 'transcode requires a video codec', path: ['video_codec'] })
    }
  })
export type AvArgs = z.infer<typeof AvArgsSchema>

const EXTENSIONS: Record<string, readonly string[]> = {
  docx: ['.docx'],
  md: ['.md', '.markdown'],
  html: ['.html', '.htm'],
  txt: ['.txt'],
  pdf: ['.pdf'],
  png: ['.png'],
  jpg: ['.jpg', '.jpeg'],
  jpeg: ['.jpg', '.jpeg'],
  webp: ['.webp'],
  svg: ['.svg'],
  tiff: ['.tif', '.tiff'],
  bmp: ['.bmp'],
  mp4: ['.mp4'],
  mov: ['.mov'],
  avi: ['.avi'],
  mkv: ['.mkv'],
  webm: ['.webm'],
  mp3: ['.mp3'],
  wav: ['.wav'],
  aac: ['.aac'],
}

export function extensionMatches(filePath: string, format: string): boolean {
  const ext = filePath.slice(filePath.lastIndexOf('.')).toLowerCase()
  return (EXTENSIONS[format] ?? []).includes(ext)
}
