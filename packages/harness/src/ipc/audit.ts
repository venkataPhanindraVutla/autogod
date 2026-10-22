/**
 * T-503: the ledger viewer and opt-in diagnostics. Everything the ledger returns is already redacted;
 * nothing here can ask for the original arguments. Export paths are chosen by the daemon, never by the caller.
 */
import { z } from 'zod'
import { TaskIdSchema } from './task-base.js'

export const LEDGER_PAGE_LIMIT = 100

export const LedgerRecordSchema = z.strictObject({
  seq: z.number().int().min(1),
  timestamp: z.string(),
  node: z.string(),
  tool: z.string(),
  /** Redacted when it was written. */
  args: z.unknown(),
  result_digest: z.string(),
  rung: z.string().max(4),
  tier: z.number().int().min(0).max(3),
  approver: z.enum(['user', 'auto', 'voice']),
  prev_hash: z.string(),
  hash: z.string(),
})
export type LedgerRecordView = z.infer<typeof LedgerRecordSchema>

export const LedgerPageParamsSchema = z.strictObject({
  before_seq: z.number().int().min(1).optional(),
  limit: z.number().int().min(1).max(LEDGER_PAGE_LIMIT).default(50),
  task_id: TaskIdSchema.optional(),
})
export const LedgerPageResultSchema = z.strictObject({
  records: z.array(LedgerRecordSchema).max(LEDGER_PAGE_LIMIT),
  next_before_seq: z.number().int().min(1).nullable(),
})

export const LedgerVerifyParamsSchema = z.strictObject({})
export const VerifyResultSchema = z.union([
  z.strictObject({ ok: z.literal(true), rows: z.number().int().min(0) }),
  z.strictObject({ ok: z.literal(false), seq: z.number().int(), reason: z.string().max(100) }),
])

export const ExportParamsSchema = z.strictObject({})
export const ExportResultSchema = z.strictObject({ path: z.string().min(1).max(4096), rows: z.number().int().min(0) })

/** Diagnostics are a deliberate setting: click or key, never voice (a voice method is invalid params). */
export const SettingsDiagnosticsParamsSchema = z.strictObject({
  enabled: z.boolean(),
  method: z.enum(['click', 'key']),
})
export const DiagnosticsStatusSchema = z.strictObject({
  enabled: z.boolean(),
  events: z.number().int().min(0),
  bytes: z.number().int().min(0),
})
export const DiagnosticsExportResultSchema = z.strictObject({ path: z.string().min(1).max(4096), events: z.number().int().min(0) })
export const DiagnosticsStatusParamsSchema = z.strictObject({})

export const AUDIT_METHODS = {
  'ledger.page': { params: LedgerPageParamsSchema, result: LedgerPageResultSchema },
  'ledger.verify': { params: LedgerVerifyParamsSchema, result: VerifyResultSchema },
  'ledger.export': { params: ExportParamsSchema, result: ExportResultSchema },
  'settings.diagnostics': { params: SettingsDiagnosticsParamsSchema, result: DiagnosticsStatusSchema },
  'diagnostics.status': { params: DiagnosticsStatusParamsSchema, result: DiagnosticsStatusSchema },
  'diagnostics.export': { params: ExportParamsSchema, result: DiagnosticsExportResultSchema },
} as const
