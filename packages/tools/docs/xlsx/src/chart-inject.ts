import { OpError } from './op-error.js'
import { esc } from './chart-xml.js'
import { readZip, writeZip, type ZipEntries } from './zip.js'

const REL_NS = 'http://schemas.openxmlformats.org/package/2006/relationships'
const T_DRAWING = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing'
const T_CHART = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart'
const CT_DRAWING = 'application/vnd.openxmlformats-officedocument.drawing+xml'
const CT_CHART = 'application/vnd.openxmlformats-officedocument.drawingml.chart+xml'

export interface ChartPart {
  sheet: string
  xml: string
  anchor: { col: number; row: number; toCol: number; toRow: number }
}

/** Parts exceljs drops when it loads and saves a workbook. */
export function droppableParts(entries: ZipEntries): string[] {
  const found = new Set<string>()
  for (const name of entries.keys()) {
    const match = /^xl\/(charts|pivotTables|pivotCache|slicers|slicerCaches)\//.exec(name)
    if (match) found.add(match[1]!)
  }
  return [...found]
}

export function countCharts(entries: ZipEntries): number {
  return [...entries.keys()].filter((name) => /^xl\/charts\/chart\d+\.xml$/.test(name)).length
}

function text(entries: ZipEntries, name: string): string {
  const data = entries.get(name)
  if (!data) throw new OpError('E_UNSUPPORTED', `the package is missing ${name}`)
  return data.toString('utf8')
}

function unescapeXml(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
}

function attr(tag: string, name: string): string | undefined {
  const match = new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(tag)
  return match ? unescapeXml(match[1]!) : undefined
}

function relationships(xml: string): { id: string; type: string; target: string }[] {
  const out: { id: string; type: string; target: string }[] = []
  for (const match of xml.matchAll(/<Relationship\s[^>]*>/g)) {
    const id = attr(match[0], 'Id')
    const type = attr(match[0], 'Type')
    const target = attr(match[0], 'Target')
    if (id && type && target) out.push({ id, type, target })
  }
  return out
}

function resolveTarget(fromDir: string, target: string): string {
  const parts = (target.startsWith('/') ? target.slice(1) : `${fromDir}/${target}`).split('/')
  const out: string[] = []
  for (const part of parts) {
    if (part === '..') out.pop()
    else if (part !== '.' && part !== '') out.push(part)
  }
  return out.join('/')
}

function dirOf(name: string): string {
  return name.slice(0, name.lastIndexOf('/'))
}

function relsNameFor(part: string): string {
  const slash = part.lastIndexOf('/')
  return `${part.slice(0, slash)}/_rels/${part.slice(slash + 1)}.rels`
}

function nextId(taken: Iterable<string>): string {
  let max = 0
  for (const id of taken) {
    const match = /^rId(\d+)$/.exec(id)
    if (match) max = Math.max(max, Number(match[1]))
  }
  return `rId${max + 1}`
}

function firstFree(entries: ZipEntries, prefix: string, suffix: string): number {
  let n = 1
  while (entries.has(`${prefix}${n}${suffix}`)) n += 1
  return n
}

function sheetPartOf(entries: ZipEntries, sheet: string): string {
  const workbook = text(entries, 'xl/workbook.xml')
  let rid: string | undefined
  for (const match of workbook.matchAll(/<sheet\s[^>]*>/g)) {
    if (attr(match[0], 'name') === sheet) {
      rid = attr(match[0], 'r:id')
      break
    }
  }
  if (!rid) throw new OpError('E_UNSUPPORTED', `the sheet "${sheet}" does not exist in the workbook`)
  const rels = relationships(text(entries, 'xl/_rels/workbook.xml.rels'))
  const rel = rels.find((item) => item.id === rid)
  if (!rel) throw new OpError('E_UNSUPPORTED', 'the workbook relationships are inconsistent')
  return resolveTarget('xl', rel.target)
}

export function sheetNames(entries: ZipEntries): string[] {
  const workbook = text(entries, 'xl/workbook.xml')
  const names: string[] = []
  for (const match of workbook.matchAll(/<sheet\s[^>]*>/g)) {
    const name = attr(match[0], 'name')
    if (name) names.push(name)
  }
  return names
}

function addRelationship(rels: string | undefined, id: string, type: string, target: string): string {
  const item = `<Relationship Id="${id}" Type="${type}" Target="${esc(target)}"/>`
  if (!rels) return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${REL_NS}">${item}</Relationships>`
  return rels.replace(/<\/Relationships>\s*$/, `${item}</Relationships>`)
}

function addOverride(contentTypes: string, partName: string, type: string): string {
  return contentTypes.replace('</Types>', `<Override PartName="${partName}" ContentType="${type}"/></Types>`)
}

function anchorXml(part: ChartPart, id: number, rid: string): string {
  const pos = (tag: 'from' | 'to', col: number, row: number): string =>
    `<xdr:${tag}><xdr:col>${col}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${row}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:${tag}>`
  return (
    `<xdr:twoCellAnchor xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">` +
    `${pos('from', part.anchor.col, part.anchor.row)}${pos('to', part.anchor.toCol, part.anchor.toRow)}` +
    `<xdr:graphicFrame macro=""><xdr:nvGraphicFramePr><xdr:cNvPr id="${id}" name="Chart ${id}"/><xdr:cNvGraphicFramePr/></xdr:nvGraphicFramePr>` +
    `<xdr:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></xdr:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart">` +
    `<c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:id="${rid}"/>` +
    `</a:graphicData></a:graphic></xdr:graphicFrame><xdr:clientData/></xdr:twoCellAnchor>`
  )
}

const AFTER_DRAWING = /<(legacyDrawing|legacyDrawingHF|drawingHF|picture|oleObjects|controls|webPublishItems|tableParts|extLst)[\s>/]/

function attachChart(entries: ZipEntries, part: ChartPart): void {
  const sheetPart = sheetPartOf(entries, part.sheet)
  const sheetRelsName = relsNameFor(sheetPart)
  let sheetRels = entries.get(sheetRelsName)?.toString('utf8')
  let drawingPart: string | undefined
  if (sheetRels) {
    const rel = relationships(sheetRels).find((item) => item.type === T_DRAWING)
    if (rel) drawingPart = resolveTarget(dirOf(sheetPart), rel.target)
  }
  if (!drawingPart) {
    drawingPart = `xl/drawings/drawing${firstFree(entries, 'xl/drawings/drawing', '.xml')}.xml`
    const rid = nextId(sheetRels ? relationships(sheetRels).map((item) => item.id) : [])
    sheetRels = addRelationship(sheetRels, rid, T_DRAWING, `../drawings/${drawingPart.split('/').pop()}`)
    entries.set(sheetRelsName, Buffer.from(sheetRels))
    let sheetXml = text(entries, sheetPart)
    const tag = `<drawing xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:id="${rid}"/>`
    const next = AFTER_DRAWING.exec(sheetXml)
    sheetXml = next ? sheetXml.slice(0, next.index) + tag + sheetXml.slice(next.index) : sheetXml.replace('</worksheet>', `${tag}</worksheet>`)
    entries.set(sheetPart, Buffer.from(sheetXml))
    entries.set(
      drawingPart,
      Buffer.from(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"></xdr:wsDr>`,
      ),
    )
    entries.set('[Content_Types].xml', Buffer.from(addOverride(text(entries, '[Content_Types].xml'), `/${drawingPart}`, CT_DRAWING)))
  }

  const chartNumber = firstFree(entries, 'xl/charts/chart', '.xml')
  const chartPart = `xl/charts/chart${chartNumber}.xml`
  entries.set(chartPart, Buffer.from(part.xml))
  entries.set('[Content_Types].xml', Buffer.from(addOverride(text(entries, '[Content_Types].xml'), `/${chartPart}`, CT_CHART)))

  const drawingRelsName = relsNameFor(drawingPart)
  const drawingRels = entries.get(drawingRelsName)?.toString('utf8')
  const chartRid = nextId(drawingRels ? relationships(drawingRels).map((item) => item.id) : [])
  entries.set(drawingRelsName, Buffer.from(addRelationship(drawingRels, chartRid, T_CHART, `../charts/chart${chartNumber}.xml`)))

  let drawing = text(entries, drawingPart)
  let id = 1
  for (const match of drawing.matchAll(/<[\w:]*cNvPr\s[^>]*>/g)) id = Math.max(id, Number(attr(match[0], 'id') ?? 0))
  const close = /<\/(?:[\w]+:)?wsDr>\s*$/.exec(drawing)
  if (!close) throw new OpError('E_UNSUPPORTED', 'the sheet drawing is not in a form that can take a chart')
  drawing = drawing.slice(0, close.index) + anchorXml(part, id + 1, chartRid) + drawing.slice(close.index)
  entries.set(drawingPart, Buffer.from(drawing))
}

/** Adds chart parts to an exceljs-written package. Returns the new package. */
export function injectCharts(packageBytes: Buffer, parts: readonly ChartPart[]): Buffer {
  const entries = readZip(packageBytes)
  for (const part of parts) attachChart(entries, part)
  return writeZip(entries)
}
