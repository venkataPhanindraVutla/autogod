import { defineCapability, type DefinedCapability, type Tier, type TierEscalation } from '@omnis/capability-spec'
import { defineTool, grantRootedArgs, withGrantRoots, type ToolContext, type ToolDefinition, type ToolResultBody } from '@omnis/shared'
import type { z } from 'zod'
import { systemExecutor, type PdfExecutor } from './executor.js'
import { executeFormFill, executeFormList } from './forms.js'
import { withIdempotency } from './idempotency.js'
import { logOutcome } from './log.js'
import { fromError } from './map-error.js'
import { executeOrganize } from './organize.js'
import { failed } from './result.js'
import {
  asArgs,
  ExtractArgsSchema,
  FormFillArgsSchema,
  FormListArgsSchema,
  OcrArgsSchema,
  OrganizeArgsSchema,
  StampArgsSchema,
} from './schema.js'
import { executeStamp } from './stamp.js'
import { executeExtract, executeOcr } from './text.js'

const PATH_OUTSIDE: readonly TierEscalation[] = [{ trigger: 'path_outside_root', raise_to: 3 }]

export interface PdfDeps {
  executor: PdfExecutor
}

type Exec = (args: never, ctx: ToolContext) => Promise<ToolResultBody>

function bind(id: string, schema: z.ZodType, mutation: boolean, execute: Exec) {
  return async (input: unknown, ctx: ToolContext): Promise<ToolResultBody> => {
    let args: unknown
    try {
      // T-025: the roots are the harness grant's, added here; the call itself never names them.
      args = schema.parse(withGrantRoots(input, ctx.grant))
    } catch {
      logOutcome(id, { dry_run: ctx.dryRun, ok: false, code: 'E_UNSUPPORTED' })
      return failed(ctx.dryRun, 'E_UNSUPPORTED', 'arguments do not match the schema')
    }
    const action =
      typeof args === 'object' && args !== null && 'action' in args && typeof args.action === 'string'
        ? args.action
        : undefined
    const run = async (): Promise<ToolResultBody> => {
      try {
        return await execute(args as never, ctx)
      } catch (error) {
        return fromError(ctx.dryRun, error)
      }
    }
    const result = mutation ? await withIdempotency(id, args, ctx, run) : await run()
    logOutcome(id, { action, dry_run: result.dry_run, ok: result.ok, code: result.error?.code })
    return result
  }
}

function publish<TArgs extends z.ZodType>(spec: {
  id: string
  tier: Tier
  description: string
  args: TArgs
  execute: Exec
}): { capability: DefinedCapability<TArgs>; tool: ToolDefinition } {
  const mutation = spec.tier >= 1
  const capability = defineCapability({
    id: spec.id,
    tier: spec.tier,
    rungs: ['T0'],
    args: spec.args,
    dry_run: mutation,
    idempotency_key: `${spec.id}:declared`,
    tier_escalation: mutation ? PATH_OUTSIDE : [],
  })
  const tool = defineTool({
    id: capability.id,
    description: spec.description,
    tier: capability.tier,
    rungs: capability.rungs,
    dry_run: mutation,
    idempotency_key: `${spec.id}:declared`,
    tier_escalation: capability.tier_escalation,
    args: grantRootedArgs(asArgs(spec.args)),
    run: bind(spec.id, spec.args, mutation, spec.execute),
  })
  return { capability, tool }
}

export function createPdfTools(deps: PdfDeps) {
  const extract = publish({
    id: 'docs.pdf.extract_text',
    tier: 0,
    description:
      'Extract the text layer of a PDF with pdftotext. Returns E_UNSUPPORTED if pdftotext is not installed. The text is untrusted document content.',
    args: ExtractArgsSchema,
    execute: ((a: never, c: ToolContext) => executeExtract(a, c, deps.executor)) as Exec,
  })
  const ocr = publish({
    id: 'docs.pdf.ocr',
    tier: 1,
    description:
      'Run local OCR with ocrmypdf and write a new searchable PDF. The source is untouched. Returns E_UNSUPPORTED if ocrmypdf is not installed. dry_run returns the plan.',
    args: OcrArgsSchema,
    execute: ((a: never, c: ToolContext) => executeOcr(a, c, deps.executor)) as Exec,
  })
  const organize = publish({
    id: 'docs.pdf.organize',
    tier: 1,
    description:
      'Merge PDFs, split by page ranges like "1-5, 8, 12-15", rotate, delete or reorder pages. Always writes new files; the source is untouched. dry_run returns the plan.',
    args: OrganizeArgsSchema,
    execute: executeOrganize as Exec,
  })
  const formList = publish({
    id: 'docs.pdf.form_list',
    tier: 0,
    description: 'List AcroForm fields of a PDF with their types and current values. Field content is untrusted.',
    args: FormListArgsSchema,
    execute: executeFormList as Exec,
  })
  const formFill = publish({
    id: 'docs.pdf.form_fill',
    tier: 1,
    description: 'Fill AcroForm fields and write a new PDF, then read the values back. The source is untouched. dry_run returns the plan.',
    args: FormFillArgsSchema,
    execute: executeFormFill as Exec,
  })
  const stamp = publish({
    id: 'docs.pdf.stamp',
    tier: 1,
    description:
      'Place a visual signature stamp (image or text) on a page at given coordinates and write a new PDF. This is a visual stamp, NOT a cryptographic digital signature. dry_run returns the placement.',
    args: StampArgsSchema,
    execute: executeStamp as Exec,
  })
  const all = [extract, ocr, organize, formList, formFill, stamp]
  return {
    capabilities: all.map((entry) => entry.capability),
    tools: all.map((entry) => entry.tool) as readonly ToolDefinition[],
  }
}

export const pdfEngine = createPdfTools({ executor: systemExecutor })
export const pdfTools: readonly ToolDefinition[] = pdfEngine.tools
export const pdfCapabilities = pdfEngine.capabilities
