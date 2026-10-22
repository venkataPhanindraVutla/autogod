import { trimDuration } from './schema.js'
import type { AvArgs } from './schema.js'

const num = (value: number): string => String(Math.round(value * 1000) / 1000)

/** Properties the output must show when read back with ffprobe. */
export interface PlannedAv {
  duration_s?: number
  width?: number
  height?: number
  audio_streams?: number
}

export function plannedProperties(args: AvArgs): PlannedAv {
  if (args.mode !== 'transcode') return {}
  const plan: PlannedAv = {}
  if (args.trim) plan.duration_s = trimDuration(args.trim)
  if (args.width !== undefined && args.height !== undefined) {
    plan.width = args.width
    plan.height = args.height
  }
  if (args.audio) plan.audio_streams = 1
  return plan
}

function audioFilters(args: AvArgs): string[] {
  const out: string[] = []
  if (args.fade?.in_s !== undefined) out.push(`afade=t=in:st=0:d=${num(args.fade.in_s)}`)
  if (args.fade?.out_s !== undefined && args.trim) {
    out.push(`afade=t=out:st=${num(trimDuration(args.trim) - args.fade.out_s)}:d=${num(args.fade.out_s)}`)
  }
  return out
}

/**
 * Every token is a fixed flag or a schema enum or number. The argument
 * list is never split, joined into a shell string, or extended with a
 * caller-supplied flag blob. Filter strings are templated from numbers only.
 */
export function buildFfmpegArgs(args: AvArgs): string[] {
  const argv = ['-hide_banner', '-nostdin']
  if (args.hwaccel === 'videotoolbox') argv.push('-hwaccel', 'videotoolbox')
  argv.push('-i', args.source)
  const extra = args.audio ? ('replace_with' in args.audio ? args.audio.replace_with : args.audio.mix_with) : undefined
  if (extra !== undefined) argv.push('-i', extra)
  if (args.mode === 'extract_audio') {
    argv.push('-vn')
  } else {
    if (args.trim) {
      argv.push('-ss', num(args.trim.start_s), '-t', num(trimDuration(args.trim)))
    }
    if (args.video_codec) argv.push('-c:v', args.video_codec)
    if (args.fps !== undefined) argv.push('-r', String(args.fps))
    if (args.width !== undefined && args.height !== undefined) argv.push('-s', `${args.width}x${args.height}`)
    if (args.video_bitrate_kbps !== undefined) argv.push('-b:v', `${args.video_bitrate_kbps}k`)
    const video: string[] = []
    if (args.fade?.in_s !== undefined) video.push(`fade=t=in:st=0:d=${num(args.fade.in_s)}`)
    if (args.fade?.out_s !== undefined && args.trim) {
      video.push(`fade=t=out:st=${num(trimDuration(args.trim) - args.fade.out_s)}:d=${num(args.fade.out_s)}`)
    }
    if (video.length > 0) argv.push('-vf', video.join(','))
    const afilters = audioFilters(args)
    if (args.audio && 'mix_with' in args.audio) {
      const tail = afilters.length > 0 ? `,${afilters.join(',')}` : ''
      argv.push(
        '-filter_complex',
        `[1:a]volume=${num(args.audio.gain_db)}dB[mix];[0:a][mix]amix=inputs=2:duration=first:normalize=0${tail}[aout]`,
        '-map',
        '0:v:0',
        '-map',
        '[aout]',
      )
    } else {
      if (args.audio) argv.push('-map', '0:v:0', '-map', '1:a:0', '-shortest')
      if (afilters.length > 0) argv.push('-af', afilters.join(','))
    }
  }
  if (args.audio_codec) argv.push('-c:a', args.audio_codec)
  if (args.audio_bitrate_kbps !== undefined) argv.push('-b:a', `${args.audio_bitrate_kbps}k`)
  argv.push('-y', args.dest)
  return argv
}

export function buildProbeArgs(output: string): string[] {
  return ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', output]
}
