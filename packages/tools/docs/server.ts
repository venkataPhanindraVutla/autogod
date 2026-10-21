/** One MCP server for the docs domain: docx, xlsx and pdf share granted roots and the soffice/pdftotext adapters. */
import { runStdioToolServer } from '../../shared/src/index.js'
import { docxTools } from './docx/src/index.js'
import { pdfTools } from './pdf/src/index.js'
import { xlsxTools } from './xlsx/src/index.js'

runStdioToolServer({
  serverName: 'omnis-docs',
  tools: [...docxTools, ...xlsxTools, ...pdfTools],
})
