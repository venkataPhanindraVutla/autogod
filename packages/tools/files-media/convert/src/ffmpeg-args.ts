import type { AvArgs } from './schema.js'

/**
 * Every token is a fixed flag or a schema enum or integer. The argument
 * list is never split, joined into a shell string, or extended with a
 * caller-supplied flag blob.
 */
export function buildFfmpegArgs(args: AvArgs): string[] {
  const argv = ['-hide_banner', '-nostdin']
  if (args.hwaccel === 'videotoolbox') argv.push('-hwaccel', 'videotoolbox')
  argv.push('-i', args.input)
  if (args.mode === 'extract_audio') {
    argv.push('-vn')
  } else {
    if (args.video_codec) argv.push('-c:v', args.video_codec)
    if (args.fps !== undefined) argv.push('-r', String(args.fps))
    if (args.width !== undefined && args.height !== undefined) argv.push('-s', `${args.width}x${args.height}`)
    if (args.video_bitrate_kbps !== undefined) argv.push('-b:v', `${args.video_bitrate_kbps}k`)
  }
  if (args.audio_codec) argv.push('-c:a', args.audio_codec)
  if (args.audio_bitrate_kbps !== undefined) argv.push('-b:a', `${args.audio_bitrate_kbps}k`)
  argv.push('-y', args.output)
  return argv
}
