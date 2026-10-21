import JSZip from 'jszip'
import { OpError } from './op-error.js'
import { attr, childEls, el, parseXml, serializeXml, walk, XmlError, type XmlDocument, type XmlElement } from './xml.js'

const W_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const REL_COMMENTS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments'
const REL_OFFICE_DOC = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument'
const CT_COMMENTS = 'application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml'

// A document is untrusted input: bound what opening it can cost.
export const MAX_DOCX_BYTES = 50 * 1024 * 1024
const MAX_ENTRIES = 3000
const MAX_UNCOMPRESSED_BYTES = 200 * 1024 * 1024
const MAX_PART_CHARS = 40 * 1024 * 1024

function unreadable(): OpError {
  return new OpError('E_UNSUPPORTED', 'the file is not a readable DOCX document')
}

function resolveTarget(base: string, target: string): string {
  if (target.startsWith('/')) return target.slice(1)
  const parts = base.split('/')
  parts.pop()
  for (const segment of target.split('/')) {
    if (segment === '..') parts.pop()
    else if (segment !== '.' && segment !== '') parts.push(segment)
  }
  return parts.join('/')
}

function relsFor(part: string): string {
  const index = part.lastIndexOf('/')
  return `${part.slice(0, index + 1)}_rels/${part.slice(index + 1)}.rels`
}

export class DocxPackage {
  readonly docPath: string
  document: XmlDocument
  comments: XmlDocument | null
  commentsPath: string | null
  private readonly zip: JSZip

  private constructor(zip: JSZip, docPath: string, document: XmlDocument, comments: XmlDocument | null, commentsPath: string | null) {
    this.zip = zip
    this.docPath = docPath
    this.document = document
    this.comments = comments
    this.commentsPath = commentsPath
  }

  static async open(bytes: Uint8Array): Promise<DocxPackage> {
    if (bytes.byteLength > MAX_DOCX_BYTES) throw new OpError('E_DENIED', 'the document is larger than the size limit')
    let zip: JSZip
    try {
      zip = await JSZip.loadAsync(bytes)
    } catch {
      throw unreadable()
    }
    const names = Object.keys(zip.files)
    if (names.length > MAX_ENTRIES) throw new OpError('E_DENIED', 'the document has too many parts')
    let total = 0
    for (const name of names) {
      const size = (zip.files[name] as unknown as { _data?: { uncompressedSize?: number } })._data?.uncompressedSize
      total += typeof size === 'number' ? size : 0
    }
    if (total > MAX_UNCOMPRESSED_BYTES) throw new OpError('E_DENIED', 'the document expands beyond the size limit')

    const readPart = async (name: string): Promise<string | null> => {
      const file = zip.file(name)
      if (!file) return null
      const text = await file.async('string')
      if (text.length > MAX_PART_CHARS) throw new OpError('E_DENIED', 'a document part is larger than the size limit')
      return text
    }
    try {
      let docPath = 'word/document.xml'
      const rootRels = await readPart('_rels/.rels')
      if (rootRels) {
        for (const rel of childEls(parseXml(rootRels).root, 'Relationship')) {
          if (attr(rel, 'Type') === REL_OFFICE_DOC) docPath = resolveTarget('x', attr(rel, 'Target') ?? docPath)
        }
      }
      const docText = await readPart(docPath)
      if (docText === null) throw unreadable()
      const document = parseXml(docText)
      if (document.root.name !== 'w:document' || !document.root.attrs.includes('xmlns:w=')) throw unreadable()

      let commentsPath: string | null = null
      const docRels = await readPart(relsFor(docPath))
      if (docRels) {
        for (const rel of childEls(parseXml(docRels).root, 'Relationship')) {
          if (attr(rel, 'Type') === REL_COMMENTS) commentsPath = resolveTarget(docPath, attr(rel, 'Target') ?? 'comments.xml')
        }
      }
      let comments: XmlDocument | null = null
      if (commentsPath) {
        const text = await readPart(commentsPath)
        if (text === null) commentsPath = null
        else comments = parseXml(text)
      }
      return new DocxPackage(zip, docPath, document, comments, commentsPath)
    } catch (error) {
      if (error instanceof XmlError) throw unreadable()
      throw error
    }
  }

  get body(): XmlElement {
    const body = childEls(this.document.root, 'w:body')[0]
    if (!body) throw unreadable()
    return body
  }

  /** Revision and annotation ids share one space in document.xml; take the next free one. */
  nextRevisionId(): number {
    let max = 0
    walk(this.document.root, (element) => {
      const raw = attr(element, 'w:id')
      if (raw !== undefined && /^\d+$/.test(raw)) max = Math.max(max, Number(raw))
    })
    return max + 1
  }

  async ensureComments(): Promise<XmlDocument> {
    if (this.comments) return this.comments
    const path = 'word/comments.xml'
    if (this.zip.file(path)) throw new OpError('E_UNSUPPORTED', 'the document has an unlinked comments part')
    this.comments = {
      prolog: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n',
      root: { ...el('w:comments', { 'xmlns:w': W_NS }), selfClosing: false },
    }
    this.commentsPath = path

    const ct = await this.zip.file('[Content_Types].xml')?.async('string')
    if (ct === undefined || !ct.includes('</Types>')) throw unreadable()
    this.zip.file(
      '[Content_Types].xml',
      ct.replace('</Types>', `<Override PartName="/${path}" ContentType="${CT_COMMENTS}"/></Types>`),
    )

    const relsPath = relsFor(this.docPath)
    const existing = await this.zip.file(relsPath)?.async('string')
    const rel = `<Relationship Id="rIdOmnisComments" Type="${REL_COMMENTS}" Target="comments.xml"/>`
    this.zip.file(
      relsPath,
      existing && existing.includes('</Relationships>')
        ? existing.replace('</Relationships>', `${rel}</Relationships>`)
        : `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rel}</Relationships>`,
    )
    return this.comments
  }

  async save(): Promise<Uint8Array> {
    this.zip.file(this.docPath, serializeXml(this.document))
    if (this.comments && this.commentsPath) this.zip.file(this.commentsPath, serializeXml(this.comments))
    return this.zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' })
  }
}

/** Re-open produced bytes and prove every XML part is well formed. Returns the part names checked. */
export async function validateDocx(bytes: Uint8Array): Promise<string[]> {
  const zip = await JSZip.loadAsync(bytes)
  const checked: string[] = []
  for (const name of Object.keys(zip.files)) {
    if (zip.files[name]!.dir) continue
    if (!/\.(xml|rels)$/.test(name)) continue
    parseXml(await zip.files[name]!.async('string'))
    checked.push(name)
  }
  if (!zip.file('[Content_Types].xml') || !checked.some((name) => name.endsWith('document.xml'))) {
    throw new XmlError('required parts are missing')
  }
  return checked
}
