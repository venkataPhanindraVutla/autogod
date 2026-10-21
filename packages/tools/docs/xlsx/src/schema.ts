import { z } from 'zod'

const roots = z.array(z.string().min(1)).min(1)

const sheetName = z
  .string()
  .min(1)
  .max(31)
  .regex(/^[^[\]:*?/\\]+$/, 'sheet names cannot contain [ ] : * ? / \\')

const cellAddress = z.string().regex(/^\$?[A-Za-z]{1,3}\$?[1-9][0-9]{0,6}$/, 'expected a cell like B7')
const rangeText = z.string().regex(/^\$?[A-Za-z]{1,3}\$?[1-9][0-9]{0,6}(:\$?[A-Za-z]{1,3}\$?[1-9][0-9]{0,6})?$/, 'expected a range like A1:C9')
const columnLetters = z.string().regex(/^[A-Za-z]{1,3}$/, 'expected a column like C')
const hex = z.string().regex(/^[0-9A-Fa-f]{6}$/, 'expected a 6 digit hex colour')
const title = z.string().min(1).max(255)

/** Dates are explicit so a model cannot smuggle a type through a string. */
const CellValueSchema = z.union([
  z.string().max(32_767),
  z.number().finite(),
  z.boolean(),
  z.null(),
  z.object({ date: z.string().min(8).max(40) }).strict(),
])
export type CellValue = z.infer<typeof CellValueSchema>

const CreateSheet = z.object({ op: z.literal('create_sheet'), sheet: sheetName }).strict()

const WriteRange = z
  .object({
    op: z.literal('write_range'),
    sheet: sheetName,
    start: cellAddress,
    values: z.array(z.array(CellValueSchema).min(1).max(1_000)).min(1).max(20_000),
  })
  .strict()

const BorderSchema = z
  .object({
    style: z.enum(['thin', 'medium', 'thick', 'dashed', 'dotted', 'double']),
    color: hex.optional(),
    sides: z.array(z.enum(['top', 'bottom', 'left', 'right'])).min(1).optional(),
  })
  .strict()

const FormatRange = z
  .object({
    op: z.literal('format_range'),
    sheet: sheetName,
    range: rangeText,
    bold: z.boolean().optional(),
    italic: z.boolean().optional(),
    font_color: hex.optional(),
    fill: hex.optional(),
    number_format: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[^\u0000-\u001f]+$/)
      .optional(),
    horizontal: z.enum(['left', 'center', 'right', 'fill', 'justify']).optional(),
    vertical: z.enum(['top', 'middle', 'bottom']).optional(),
    wrap_text: z.boolean().optional(),
    border: BorderSchema.optional(),
    column_width: z.number().min(1).max(255).optional(),
    row_height: z.number().min(1).max(409).optional(),
  })
  .strict()

const SetFormula = z
  .object({
    op: z.literal('set_formula'),
    sheet: sheetName,
    formulas: z
      .array(z.object({ cell: cellAddress, formula: z.string().min(1).max(8_192) }).strict())
      .min(1)
      .max(1_000),
  })
  .strict()

const Sort = z
  .object({
    op: z.literal('sort'),
    sheet: sheetName,
    range: rangeText,
    by_column: columnLetters,
    order: z.enum(['asc', 'desc']).default('asc'),
    has_header: z.boolean().default(true),
  })
  .strict()

const FilterCriterion = z
  .object({
    column: columnLetters,
    comparison: z.enum(['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'contains']),
    value: z.union([z.string().max(1_000), z.number().finite()]),
  })
  .strict()

const Filter = z
  .object({
    op: z.literal('filter'),
    sheet: sheetName,
    range: rangeText,
    criteria: z.array(FilterCriterion).max(10).optional(),
  })
  .strict()

const PivotSummary = z
  .object({
    op: z.literal('pivot_summary'),
    sheet: sheetName,
    source_range: rangeText,
    row_field: z.string().min(1).max(255),
    value_field: z.string().min(1).max(255),
    aggregate: z.enum(['sum', 'count', 'average', 'min', 'max']),
    target_sheet: sheetName,
    target_cell: cellAddress.default('A1'),
  })
  .strict()

const AddChart = z
  .object({
    op: z.literal('add_chart'),
    sheet: sheetName,
    chart_type: z.enum(['bar', 'line', 'pie', 'area', 'scatter']),
    data_range: rangeText,
    title,
    x_axis_title: title.optional(),
    y_axis_title: title.optional(),
    legend: z.enum(['right', 'left', 'top', 'bottom', 'none']).default('right'),
    bar_direction: z.enum(['column', 'bar']).default('column'),
    anchor_cell: cellAddress.optional(),
    width_columns: z.number().int().min(3).max(40).default(9),
    height_rows: z.number().int().min(6).max(80).default(18),
  })
  .strict()

export const WriteOpSchema = z.discriminatedUnion('op', [CreateSheet, WriteRange, FormatRange])
export const FormulaOpSchema = z.discriminatedUnion('op', [SetFormula])
export const PivotOpSchema = z.discriminatedUnion('op', [Sort, Filter, PivotSummary])
export const ChartOpSchema = z.discriminatedUnion('op', [AddChart])

export type Operation =
  | z.infer<typeof WriteOpSchema>
  | z.infer<typeof FormulaOpSchema>
  | z.infer<typeof PivotOpSchema>
  | z.infer<typeof ChartOpSchema>
export type AddChartOp = z.infer<typeof AddChart>

const common = {
  roots,
  path: z.string().min(1),
  backup_dir: z.string().min(1),
}

function editSchema<T extends z.ZodType>(ops: T, extra: z.ZodRawShape = {}) {
  return z
    .object({
      ...common,
      ...extra,
      operations: z.array(ops).min(1).max(200).optional(),
      undo_handle: z.string().min(1).optional(),
    })
    .strict()
    .refine((value) => (value.operations === undefined) !== (value.undo_handle === undefined), {
      message: 'give operations or undo_handle, not both',
    })
}

export const WriteArgsSchema = editSchema(WriteOpSchema, { create: z.boolean().optional() })
export const FormulaArgsSchema = editSchema(FormulaOpSchema)
export const PivotArgsSchema = editSchema(PivotOpSchema)
export const ChartArgsSchema = editSchema(ChartOpSchema)

export const RecalcArgsSchema = z
  .object({
    ...common,
    /** false reports errors and leaves the file untouched. */
    apply: z.boolean().default(false),
    undo_handle: z.string().min(1).optional(),
  })
  .strict()

export const ReadArgsSchema = z
  .object({
    roots,
    path: z.string().min(1),
    sheet: sheetName.optional(),
    range: rangeText.optional(),
    max_cells: z.number().int().min(1).max(20_000).default(2_000),
  })
  .strict()

export type EditArgs = {
  roots: string[]
  path: string
  backup_dir: string
  create?: boolean | undefined
  operations?: Operation[] | undefined
  undo_handle?: string | undefined
}
export type RecalcArgs = z.infer<typeof RecalcArgsSchema>
export type ReadArgs = z.infer<typeof ReadArgsSchema>

export function asArgs(schema: z.ZodType): {
  parse(input: unknown): unknown
  toJSONSchema(): Record<string, unknown>
} {
  return {
    parse(input: unknown) {
      return schema.parse(input)
    },
    toJSONSchema() {
      return z.toJSONSchema(schema) as Record<string, unknown>
    },
  }
}
