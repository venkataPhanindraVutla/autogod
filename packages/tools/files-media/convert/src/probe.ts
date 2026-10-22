import type { PlannedAv } from './ffmpeg-args.js'

export interface ObservedAv {
  duration_s: number | null
  width: number | null
  height: number | null
  audio_streams: number
}

const DURATION_TOLERANCE_S = 0.5

/** Reads the fields we compare out of ffprobe JSON; anything unparseable yields null. */
export function parseProbe(raw: string): ObservedAv | null {
  let json: unknown
  try {
    json = JSON.parse(raw)
  } catch {
    return null
  }
  if (typeof json !== 'object' || json === null) return null
  const root = json as { streams?: unknown; format?: { duration?: unknown } }
  const streams = Array.isArray(root.streams) ? (root.streams as Record<string, unknown>[]) : []
  const video = streams.find((stream) => stream.codec_type === 'video')
  const duration = Number(root.format?.duration)
  return {
    duration_s: Number.isFinite(duration) ? duration : null,
    width: typeof video?.width === 'number' ? video.width : null,
    height: typeof video?.height === 'number' ? video.height : null,
    audio_streams: streams.filter((stream) => stream.codec_type === 'audio').length,
  }
}

export function compareProbe(plan: PlannedAv, seen: ObservedAv): string | null {
  const issues: string[] = []
  if (plan.duration_s !== undefined && (seen.duration_s === null || Math.abs(seen.duration_s - plan.duration_s) > DURATION_TOLERANCE_S)) {
    issues.push(`duration ${seen.duration_s ?? 'unknown'}s, planned ${plan.duration_s}s`)
  }
  if (plan.width !== undefined && (seen.width !== plan.width || seen.height !== plan.height)) {
    issues.push(`resolution ${seen.width ?? '?'}x${seen.height ?? '?'}, planned ${plan.width}x${plan.height}`)
  }
  if (plan.audio_streams !== undefined && seen.audio_streams !== plan.audio_streams) {
    issues.push(`${seen.audio_streams} audio streams, planned ${plan.audio_streams}`)
  }
  return issues.length > 0 ? `the output does not match the plan: ${issues.join('; ')}` : null
}
