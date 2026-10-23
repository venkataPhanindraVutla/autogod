import { defineCapability, type DefinedCapability, type TierEscalation } from '@omnis/capability-spec'
import { defineTool, grantRootedArgs, withGrantRoots, type ToolDefinition } from '@omnis/shared'
import type { z } from 'zod'
import { executeCrud } from './crud.js'
import { logOutcome } from './log.js'
import { withIdempotency } from './idempotency.js'
import { executePermissions } from './permissions.js'
import { executeRename } from './rename.js'
import { failed } from './result.js'
import {
  asArgs,
  CrudArgsSchema,
  PermissionArgsSchema,
  RenameArgsSchema,
} from './schema.js'
import type { ToolContext, ToolResultBody } from '@omnis/shared'

const PATH_OUTSIDE: readonly TierEscalation[] = [{ trigger: 'path_outside_root', raise_to: 3 }]

function bind(
  id: string,
  schema: z.ZodType,
  execute: (args: never, ctx: ToolContext) => Promise<ToolResultBody>,
): (input: unknown, ctx: ToolContext) => Promise<ToolResultBody> {
  return async (input, ctx) => {
    let args: unknown
    try {
      // T-025: the roots are the harness grant's, added here; the call itself never names them.
      args = schema.parse(withGrantRoots(input, ctx.grant))
    } catch {
      const result = failed(ctx.dryRun, 'E_UNSUPPORTED', 'arguments do not match the schema')
      logOutcome(id, { dry_run: ctx.dryRun, ok: false, code: 'E_UNSUPPORTED' })
      return result
    }
    const action =
      typeof args === 'object' && args !== null && 'action' in args && typeof args.action === 'string'
        ? args.action
        : undefined
    const result = await withIdempotency(id, args, ctx, () => execute(args as never, ctx))
    logOutcome(id, { action, dry_run: result.dry_run, ok: result.ok, code: result.error?.code })
    return result
  }
}

function publish<TArgs extends z.ZodType>(
  spec: {
    id: string
    description: string
    args: TArgs
    execute: (args: never, ctx: ToolContext) => Promise<ToolResultBody>
  },
): { capability: DefinedCapability<TArgs>; tool: ToolDefinition } {
  const capability = defineCapability({
    id: spec.id,
    tier: 1,
    rungs: ['T0'],
    args: spec.args,
    dry_run: true,
    idempotency_key: `${spec.id}:declared`,
    tier_escalation: PATH_OUTSIDE,
  })
  const tool = defineTool({
    id: capability.id,
    description: spec.description,
    tier: capability.tier,
    rungs: capability.rungs,
    dry_run: true,
    idempotency_key: capability.idempotency_key ?? `${spec.id}:declared`,
    tier_escalation: capability.tier_escalation,
    args: grantRootedArgs(asArgs(spec.args)),
    run: bind(spec.id, spec.args, spec.execute),
  })
  return { capability, tool }
}

const crud = publish({
  id: 'files.crud.run',
  description:
    'Create, read, copy, move, duplicate, rename, and trash files inside granted roots. Delete moves into a trash directory. dry_run returns the plan and does not write.',
  args: CrudArgsSchema,
  execute: executeCrud,
})

const rename = publish({
  id: 'files.crud.rename_batch',
  description:
    'Rename the files in one directory from a rule: regex replace, prefix, suffix, or a template with a counter. dry_run returns the name plan. Apply writes an undo journal.',
  args: RenameArgsSchema,
  execute: executeRename,
})

const permissions = publish({
  id: 'files.crud.set_permissions',
  description:
    'Read or set a POSIX mode and the hidden flag (UF_HIDDEN on macOS, a leading dot in the name on Linux, the Hidden attribute through attrib on Windows) inside granted roots. ACL edits and ownership changes are refused. dry_run returns the mode plan.',
  args: PermissionArgsSchema,
  execute: executePermissions,
})

export const filesCrudCapability = crud.capability
export const filesRenameBatchCapability = rename.capability
export const filesPermissionsCapability = permissions.capability

export const filesCrud = crud.tool
export const filesRenameBatch = rename.tool
export const filesPermissions = permissions.tool

export const crudTools: readonly ToolDefinition[] = [filesCrud, filesRenameBatch, filesPermissions]
