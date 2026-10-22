import { execFile } from 'node:child_process'

export interface ExecResult {
  exitCode: number
  stdout: string
  stderr: string
}

/**
 * Seam for the two external tools. Tests inject a fake; a missing binary
 * rejects with an ENOENT error (or returns exit code 127).
 */
export interface PdfExecutor {
  run(command: 'pdftotext' | 'ocrmypdf', args: readonly string[], signal: AbortSignal | undefined): Promise<ExecResult>
}

export const systemExecutor: PdfExecutor = {
  run(command, args, signal) {
    return new Promise((resolve, reject) => {
      execFile(
        command,
        [...args],
        { signal, windowsHide: true, timeout: command === 'ocrmypdf' ? 600_000 : 120_000, maxBuffer: 32 * 1024 * 1024, encoding: 'utf8' },
        (error, stdout, stderr) => {
          if (!error) return resolve({ exitCode: 0, stdout, stderr })
          const code = (error as { code?: unknown }).code
          if (typeof code === 'number') return resolve({ exitCode: code, stdout, stderr })
          reject(error)
        },
      )
    })
  },
}
