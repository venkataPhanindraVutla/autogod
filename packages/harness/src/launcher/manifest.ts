import { readFile } from 'node:fs/promises'
import { currentPlatform, isAbsolutePath, isDataToken, isKnownFolderToken } from '@omnis/shared/platform'
import { z } from 'zod'
import { CredentialNameSchema } from '../credentials/ref.js'
import { LauncherError } from './errors.js'

const ServerId = z.string().regex(/^[a-z][a-z0-9-]*$/, 'server id is lower-case words joined by hyphens')
const EnvName = z.string().regex(/^[A-Z_][A-Z0-9_]*$/, 'environment variable name')

/** Names the launcher itself sets; a manifest may not override them. */
const RESERVED_ENV = /^OMNIS_(INPUT_LOCK_PATH|HEARTBEAT_PATH|RUNTIME_DIR|ENFORCE_OWNER_ONLY_DIR|GRANTED_ROOTS|SERVER_ID)$/

export const ToolServerSchema = z
  .object({
    id: ServerId,
    /** Executable to spawn. Resolved through PATH; never run through a shell. */
    command: z.string().min(1),
    args: z.array(z.string()).default([]),
    /** Relative to the manifest file's directory. */
    cwd: z.string().min(1).optional(),
    enabled: z.boolean(),
    /** Variables that must be set in omnisd's environment. They are copied to the child. */
    requiredEnv: z.array(EnvName).default([]),
    /** Copied to the child only when set in omnisd's environment; an unset one does not skip the server. */
    optionalEnv: z.array(EnvName).default([]),
    /** Extra fixed variables for the child. Not for secrets: use `{{cred:name}}` brokers. */
    env: z.record(EnvName, z.string()).default({}),
    /**
     * Child variables whose value is a stored credential: `{ "OMNIS_BRIDGE_SECRET": "omnis-bridge" }`. The harness resolves each
     * name through the credential broker's store (never the manifest, never the model) when it starts the server. A
     * credential that is absent or unreadable leaves the variable unset, which the server must treat as "not configured".
     */
    credentialEnv: z.record(EnvName, CredentialNameSchema).default({}),
    /** Absolute directories (a leading `~/` is the user's home, `known:documents|downloads|desktop` the OS folder, `data:<name>` a folder under the per-user data directory) the server may touch. */
    grantedRoots: z.array(z.string().min(1)).default([]),
    /** Operating systems this server runs on. Absent means all; the launcher skips the server elsewhere. */
    platforms: z.array(z.enum(['darwin', 'linux', 'win32'])).min(1).optional(),
  })
  .superRefine((server, ctx) => {
    const current = currentPlatform()
    for (const name of [...Object.keys(server.env), ...Object.keys(server.credentialEnv)]) {
      if (RESERVED_ENV.test(name)) {
        ctx.addIssue({ code: 'custom', message: `${name} is set by the launcher`, path: ['env', name] })
      }
    }
    for (const [i, root] of server.grantedRoots.entries()) {
      if (!(isAbsolutePath(root, current) || root === '~' || root.startsWith('~/') || isKnownFolderToken(root) || isDataToken(root))) {
        ctx.addIssue({ code: 'custom', message: 'granted roots are absolute paths', path: ['grantedRoots', i] })
      }
    }
  })
export type ToolServerConfig = z.infer<typeof ToolServerSchema>

export const WatchdogSchema = z.object({
  enabled: z.boolean(),
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  timeoutMs: z.number().int().positive().optional(),
})
export type WatchdogConfig = z.infer<typeof WatchdogSchema>

export const ToolServerManifestSchema = z
  .object({
    version: z.literal(1),
    watchdog: WatchdogSchema.optional(),
    servers: z.array(ToolServerSchema),
  })
  .superRefine((manifest, ctx) => {
    const seen = new Set<string>()
    for (const [i, server] of manifest.servers.entries()) {
      if (seen.has(server.id)) {
        ctx.addIssue({ code: 'custom', message: `duplicate server id ${server.id}`, path: ['servers', i, 'id'] })
      }
      seen.add(server.id)
    }
  })
export type ToolServerManifest = z.infer<typeof ToolServerManifestSchema>

export function parseManifest(raw: unknown): ToolServerManifest {
  const parsed = ToolServerManifestSchema.safeParse(raw)
  if (!parsed.success) {
    const first = parsed.error.issues[0]
    const where = first?.path.length ? ` at ${first.path.join('.')}` : ''
    throw new LauncherError('E_MANIFEST', `tool server manifest is invalid${where}: ${first?.message ?? 'unknown'}`)
  }
  return parsed.data
}

export async function loadManifest(file: string): Promise<ToolServerManifest> {
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch {
    throw new LauncherError('E_MANIFEST', `tool server manifest ${file} could not be read`)
  }
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    throw new LauncherError('E_MANIFEST', `tool server manifest ${file} is not valid JSON`)
  }
  return parseManifest(raw)
}
