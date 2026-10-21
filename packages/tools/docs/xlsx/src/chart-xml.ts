import { absoluteRef, parseCell, parseRange, type Range } from './a1.js'
import { OpError } from './op-error.js'
import type { AddChartOp } from './schema.js'

const NS =
  'xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"'
const CAT_AX = 500_000_001
const VAL_AX = 500_000_002
const MAX_SERIES = 50

export function esc(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
}

function richTitle(text: string): string {
  return `<c:title><c:tx><c:rich><a:bodyPr/><a:p><a:r><a:t>${esc(text)}</a:t></a:r></a:p></c:rich></c:tx><c:overlay val="0"/></c:title>`
}

function colRange(sheet: string, col: number, r1: number, r2: number): string {
  return absoluteRef(sheet, { c1: col, r1, c2: col, r2 })
}

interface Layout {
  range: Range
  headerRow: number
  firstRow: number
}

/** First row holds series names, first column holds categories (or x values). */
function layoutOf(op: AddChartOp): Layout {
  const range = parseRange(op.data_range)
  if (range.r2 - range.r1 < 1 || range.c2 - range.c1 < 1) {
    throw new OpError(
      'E_UNSUPPORTED',
      'a chart needs a header row, a category column and at least one value column and one data row',
    )
  }
  if (range.c2 - range.c1 > MAX_SERIES) throw new OpError('E_UNSUPPORTED', 'a chart supports at most 50 series')
  return { range, headerRow: range.r1, firstRow: range.r1 + 1 }
}

function seriesXml(op: AddChartOp, layout: Layout, index: number): string {
  const { range, headerRow, firstRow } = layout
  const col = range.c1 + 1 + index
  const name = `<c:tx><c:strRef><c:f>${esc(colRange(op.sheet, col, headerRow, headerRow))}</c:f></c:strRef></c:tx>`
  const cat = esc(colRange(op.sheet, range.c1, firstRow, range.r2))
  const val = esc(colRange(op.sheet, col, firstRow, range.r2))
  const head = `<c:idx val="${index}"/><c:order val="${index}"/>${name}`
  switch (op.chart_type) {
    case 'bar':
      return `<c:ser>${head}<c:invertIfNegative val="0"/><c:cat><c:strRef><c:f>${cat}</c:f></c:strRef></c:cat><c:val><c:numRef><c:f>${val}</c:f></c:numRef></c:val></c:ser>`
    case 'line':
      return `<c:ser>${head}<c:marker><c:symbol val="circle"/></c:marker><c:cat><c:strRef><c:f>${cat}</c:f></c:strRef></c:cat><c:val><c:numRef><c:f>${val}</c:f></c:numRef></c:val><c:smooth val="0"/></c:ser>`
    case 'area':
    case 'pie':
      return `<c:ser>${head}<c:cat><c:strRef><c:f>${cat}</c:f></c:strRef></c:cat><c:val><c:numRef><c:f>${val}</c:f></c:numRef></c:val></c:ser>`
    case 'scatter':
      return `<c:ser>${head}<c:marker><c:symbol val="circle"/></c:marker><c:xVal><c:numRef><c:f>${cat}</c:f></c:numRef></c:xVal><c:yVal><c:numRef><c:f>${val}</c:f></c:numRef></c:yVal><c:smooth val="0"/></c:ser>`
  }
}

function axes(op: AddChartOp): string {
  const xTitle = op.x_axis_title ? richTitle(op.x_axis_title) : ''
  const yTitle = op.y_axis_title ? richTitle(op.y_axis_title) : ''
  const horizontalBars = op.chart_type === 'bar' && op.bar_direction === 'bar'
  const catPos = horizontalBars ? 'l' : 'b'
  const valPos = horizontalBars ? 'b' : 'l'
  const common = (id: number): string =>
    `<c:axId val="${id}"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/>`
  if (op.chart_type === 'scatter') {
    return (
      `<c:valAx>${common(CAT_AX)}<c:axPos val="b"/>${xTitle}<c:numFmt formatCode="General" sourceLinked="1"/><c:majorTickMark val="out"/><c:minorTickMark val="none"/><c:tickLblPos val="nextTo"/><c:crossAx val="${VAL_AX}"/><c:crosses val="autoZero"/><c:crossBetween val="midCat"/></c:valAx>` +
      `<c:valAx>${common(VAL_AX)}<c:axPos val="l"/><c:majorGridlines/>${yTitle}<c:numFmt formatCode="General" sourceLinked="1"/><c:majorTickMark val="out"/><c:minorTickMark val="none"/><c:tickLblPos val="nextTo"/><c:crossAx val="${CAT_AX}"/><c:crosses val="autoZero"/><c:crossBetween val="midCat"/></c:valAx>`
    )
  }
  return (
    `<c:catAx>${common(CAT_AX)}<c:axPos val="${catPos}"/>${xTitle}<c:numFmt formatCode="General" sourceLinked="0"/><c:majorTickMark val="out"/><c:minorTickMark val="none"/><c:tickLblPos val="nextTo"/><c:crossAx val="${VAL_AX}"/><c:crosses val="autoZero"/><c:auto val="1"/><c:lblAlgn val="ctr"/><c:lblOffset val="100"/><c:noMultiLvlLbl val="0"/></c:catAx>` +
    `<c:valAx>${common(VAL_AX)}<c:axPos val="${valPos}"/><c:majorGridlines/>${yTitle}<c:numFmt formatCode="General" sourceLinked="1"/><c:majorTickMark val="out"/><c:minorTickMark val="none"/><c:tickLblPos val="nextTo"/><c:crossAx val="${CAT_AX}"/><c:crosses val="autoZero"/><c:crossBetween val="between"/></c:valAx>`
  )
}

export function chartXml(op: AddChartOp): string {
  const layout = layoutOf(op)
  const seriesCount = layout.range.c2 - layout.range.c1
  // A pie shows one series; extra columns would be silently dropped by Excel.
  if (op.chart_type === 'pie' && seriesCount !== 1) {
    throw new OpError('E_UNSUPPORTED', 'a pie chart takes exactly one value column')
  }
  const series = Array.from({ length: seriesCount }, (_, i) => seriesXml(op, layout, i)).join('')
  const ids = `<c:axId val="${CAT_AX}"/><c:axId val="${VAL_AX}"/>`
  let plot: string
  switch (op.chart_type) {
    case 'bar':
      plot = `<c:barChart><c:barDir val="${op.bar_direction === 'bar' ? 'bar' : 'col'}"/><c:grouping val="clustered"/><c:varyColors val="0"/>${series}<c:gapWidth val="150"/>${ids}</c:barChart>`
      break
    case 'line':
      plot = `<c:lineChart><c:grouping val="standard"/><c:varyColors val="0"/>${series}<c:marker val="1"/>${ids}</c:lineChart>`
      break
    case 'area':
      plot = `<c:areaChart><c:grouping val="standard"/><c:varyColors val="0"/>${series}${ids}</c:areaChart>`
      break
    case 'pie':
      plot = `<c:pieChart><c:varyColors val="1"/>${series}<c:firstSliceAng val="0"/></c:pieChart>`
      break
    case 'scatter':
      plot = `<c:scatterChart><c:scatterStyle val="lineMarker"/><c:varyColors val="0"/>${series}${ids}</c:scatterChart>`
      break
  }
  const legendPos = { right: 'r', left: 'l', top: 't', bottom: 'b' } as const
  const legend =
    op.legend === 'none' ? '' : `<c:legend><c:legendPos val="${legendPos[op.legend]}"/><c:overlay val="0"/></c:legend>`
  const plotArea = `<c:plotArea><c:layout/>${plot}${op.chart_type === 'pie' ? '' : axes(op)}</c:plotArea>`
  return (
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<c:chartSpace ${NS}><c:roundedCorners val="0"/><c:chart>${richTitle(op.title)}<c:autoTitleDeleted val="0"/>${plotArea}${legend}<c:plotVisOnly val="1"/><c:dispBlanksAs val="gap"/></c:chart></c:chartSpace>`
  )
}

/** Default anchor: two columns right of the data, level with its header. */
export function anchorOf(op: AddChartOp): { col: number; row: number; toCol: number; toRow: number } {
  const range = parseRange(op.data_range)
  const from = op.anchor_cell ? parseCell(op.anchor_cell) : { c: range.c2 + 2, r: range.r1 }
  return {
    col: from.c - 1,
    row: from.r - 1,
    toCol: from.c - 1 + op.width_columns,
    toRow: from.r - 1 + op.height_rows,
  }
}
