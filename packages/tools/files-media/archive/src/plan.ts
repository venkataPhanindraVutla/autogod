import type { ErrorCode } from '../../../../capability-spec/src/index.js'
import type { ArchiveArgs, ArchiveFormat } from './schema.js'

export interface PublicPlan {
  engine: 'bsdtar' | '7zz'
  command: 'bsdtar' | '7zz'
  argv: string[]
  outputs: string[]
}

export type PlanFailure = { ok: false; code: ErrorCode; explanation: string }

const RAR_CREATE =
  'RAR creation is unsupported because the RAR format is proprietary. RAR extraction is supported.'

/** Format rules that do not need the filesystem. RAR creation stops here. */
export function preflight(args: ArchiveArgs): PlanFailure | null {
  if (args.action === 'create' && args.format === 'rar') {
    return { ok: false, code: 'E_UNSUPPORTED', explanation: RAR_CREATE }
  }
  if (args.passphrase && (args.format === 'tar' || args.format === 'tar.gz')) {
    return {
      ok: false,
      code: 'E_UNSUPPORTED',
      explanation: 'tar and tar.gz do not support an encryption passphrase',
    }
  }
  if (args.compression_level !== undefined) {
    const compressible =
      args.action === 'create' && (args.format === 'zip' || args.format === 'tar.gz' || args.format === '7z')
    if (!compressible) {
      return {
        ok: false,
        code: 'E_UNSUPPORTED',
        explanation:
          args.format === 'tar'
            ? 'tar has no compression level; use tar.gz'
            : 'compression level applies only when creating zip, tar.gz, or 7z',
      }
    }
  }
  return null
}

/**
 * bsdtar asks for a passphrase on the terminal. Stdin is ignored so that
 * prompt cannot hang the tool, which means encrypted zip and 7z go through
 * 7zz. The passphrase stays out of this argv.
 */
export function selectEngine(format: ArchiveFormat, encrypted: boolean): 'bsdtar' | '7zz' {
  if (format === '7z' || format === 'rar' || encrypted) return '7zz'
  return 'bsdtar'
}

export function createPlan(args: ArchiveArgs, archive: string, sources: string[]): PublicPlan {
  const engine = selectEngine(args.format, args.passphrase !== undefined)
  return {
    engine,
    command: engine,
    argv: createArgv(engine, args, archive, sources),
    outputs: [archive],
  }
}

export function listArgv(engine: 'bsdtar' | '7zz', archive: string): string[] {
  if (engine === 'bsdtar') return ['-tf', archive]
  // -slt is the stable technical listing. Silencing stdout would hide the paths.
  return ['l', '-slt', '--', archive]
}

export function extractPlan(
  args: ArchiveArgs,
  archive: string,
  destination: string,
  members: string[],
  outputs: string[],
): PublicPlan {
  const engine = selectEngine(args.format, args.passphrase !== undefined)
  return {
    engine,
    command: engine,
    argv: extractArgv(engine, args.format, archive, destination, members),
    outputs,
  }
}

function createArgv(engine: 'bsdtar' | '7zz', args: ArchiveArgs, archive: string, sources: string[]): string[] {
  const level = args.compression_level
  if (engine === '7zz') {
    const argv = ['a', `-t${args.format === 'zip' ? 'zip' : '7z'}`, '-y', '-bso0', '-bsp0']
    if (level !== undefined) argv.push(`-mx=${level}`)
    if (args.format === 'zip' && args.passphrase) argv.push('-mem=AES256')
    if (args.format === '7z' && args.passphrase) argv.push('-mhe=on')
    argv.push(archive, '--', ...sources)
    return argv
  }
  const argv = ['--format', args.format === 'zip' ? 'zip' : 'pax']
  argv.push(args.format === 'tar.gz' ? '-czf' : '-cf', archive)
  if (level !== undefined) argv.push('--options', `compression-level=${level}`)
  argv.push('--', ...sources)
  return argv
}

function extractArgv(
  engine: 'bsdtar' | '7zz',
  format: ArchiveFormat,
  archive: string,
  destination: string,
  members: string[],
): string[] {
  if (engine === 'bsdtar') return ['-xf', archive, '-C', destination, '--', ...members]
  const type = format === 'zip' ? 'zip' : format === 'rar' ? 'rar' : '7z'
  // 7zz glues the directory to -o. A separate argument would be read as a filename.
  return ['x', `-t${type}`, '-y', '-bso0', '-bsp0', `-o${destination}`, '--', archive, ...members]
}
