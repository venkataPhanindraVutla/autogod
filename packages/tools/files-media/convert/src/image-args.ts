import type { ImageArgs } from './schema.js'

export function isLossy(format: string): boolean {
  return format === 'jpg' || format === 'jpeg' || format === 'webp'
}

/**
 * vips encodes save options as a suffix on the filename. The suffix is only
 * the fixed token `lossless` or `Q=` plus the schema integer.
 */
export function buildVipsArgv(args: ImageArgs): string[] {
  const target = vipsTarget(args)
  if (args.resize) {
    return [
      'thumbnail',
      args.source,
      target,
      String(args.resize.width),
      '--height',
      String(args.resize.height),
      '--size',
      args.resize.fit === 'force' ? 'force' : 'both',
    ]
  }
  return ['copy', args.source, target]
}

/** `!` is ImageMagick's force-geometry token, added only for fit=force. */
export function buildMagickArgv(args: ImageArgs): string[] {
  const argv = [args.source]
  if (args.to === 'webp' && args.lossless === true) argv.push('-define', 'webp:lossless=true')
  if (args.quality !== undefined && isLossy(args.to)) argv.push('-quality', String(args.quality))
  if (args.resize) {
    const force = args.resize.fit === 'force' ? '!' : ''
    argv.push('-resize', `${args.resize.width}x${args.resize.height}${force}`)
  }
  argv.push(args.dest)
  return argv
}

function vipsTarget(args: ImageArgs): string {
  if (args.to === 'webp' && args.lossless === true) return `${args.dest}[lossless]`
  if (args.quality !== undefined && isLossy(args.to)) return `${args.dest}[Q=${args.quality}]`
  return args.dest
}
