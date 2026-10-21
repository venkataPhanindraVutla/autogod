import { OmnisError } from '@omnis/shared'

export type LauncherErrorCode =
  | 'E_MANIFEST'
  | 'E_RUNTIME_DIR'
  | 'E_SERVER_START'
  | 'E_DUPLICATE_CAPABILITY'
  | 'E_BAD_CAPABILITY'
  | 'E_INDEX'

/**
 * Messages name servers and capability ids only. Child stderr, arguments and
 * environment values never go into an error: any of them can carry a secret.
 */
export class LauncherError extends OmnisError {
  declare readonly code: LauncherErrorCode

  constructor(code: LauncherErrorCode, explanation: string) {
    super(code, explanation)
    this.name = 'LauncherError'
  }
}
