import { z } from './zod.js'

/**
 * ffmpeg and the archive CLIs treat a scheme or a leading dash as an
 * instruction, not a path. Reject both so a document cannot aim the tool
 * at the network or smuggle a flag.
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

const memberName = z.string().min(1).refine(isSafeMember, 'members must stay inside the destination')

export const ARCHIVE_FORMATS = ['zip', 'tar', 'tar.gz', '7z', 'rar'] as const
export const ArchiveFormatSchema = z.enum(ARCHIVE_FORMATS)
export type ArchiveFormat = z.infer<typeof ArchiveFormatSchema>

export const ArchiveArgsSchema = z
  .strictObject({
    action: z.enum(['create', 'extract']),
    format: ArchiveFormatSchema,
    /**
     * Policy scans `source` and collects nested strings.
     * Extract: the archive file. Create: the files to pack, as a string or an array.
     */
    source: z.union([localPath, z.array(localPath).min(1)]).optional(),
    /** Create: the archive to write. Policy scans `dest`. */
    dest: localPath.optional(),
    destination: localPath.optional(),
    members: z.array(memberName).min(1).optional(),
    compression_level: z.number().int().min(0).max(9).optional(),
    passphrase: z
      .string()
      .min(1)
      .max(1024)
      .refine((value) => !value.includes('\0') && !value.includes('\n') && !value.includes('\r'))
      .optional(),
  })
  .superRefine((args, ctx) => {
    if (args.action === 'create' && args.dest === undefined) {
      ctx.addIssue({ code: 'custom', message: 'create requires dest', path: ['dest'] })
    }
    if (args.action === 'create' && packedPaths(args.source).length === 0) {
      ctx.addIssue({ code: 'custom', message: 'create requires source', path: ['source'] })
    }
    if (args.action === 'extract' && typeof args.source !== 'string') {
      ctx.addIssue({ code: 'custom', message: 'extract requires source', path: ['source'] })
    }
    if (args.action === 'extract' && args.destination === undefined) {
      ctx.addIssue({ code: 'custom', message: 'extract requires a destination', path: ['destination'] })
    }
    if (args.action === 'create' && args.members !== undefined) {
      ctx.addIssue({ code: 'custom', message: 'members apply only to extract', path: ['members'] })
    }
  })

export type ArchiveArgs = z.infer<typeof ArchiveArgsSchema>

/** Create inputs. A string and an array are both scanned under `source`. */
export function packedPaths(source: string | readonly string[] | undefined): string[] {
  if (typeof source === 'string') return [source]
  if (Array.isArray(source)) return [...source]
  return []
}

/** A member is untrusted archive data. It may not leave the destination. */
export function isSafeMember(member: string): boolean {
  if (member.length === 0 || member.includes('\0') || member.includes('\\')) return false
  if (member.includes('\n') || member.includes('\r')) return false
  if (member.startsWith('/') || member.startsWith('-')) return false
  const segments = member.split('/')
  return segments.every((segment) => segment.length > 0 && segment !== '.' && segment !== '..' && !segment.startsWith('-'))
}
