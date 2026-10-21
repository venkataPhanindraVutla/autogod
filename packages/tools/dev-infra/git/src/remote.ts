import type { ErrorCode } from '../../../../capability-spec/src/index.js'

/**
 * Network git and gh stop here. The default does not spawn either binary
 * and does not open a socket. A confirmed force push still stops here.
 */
export interface GitRemoteRequest {
  op: 'clone' | 'push' | 'fetch' | 'pull' | 'sync'
  via: 'git' | 'gh'
  remote: string
  branch: string
  url: string
  dest: string
  force: boolean
  lease: boolean
}

export interface GitRemoteResult {
  ok: boolean
  code?: ErrorCode
  explanation?: string
}

export interface GitRemote {
  call(request: GitRemoteRequest): Promise<GitRemoteResult>
}

export const refusingRemote: GitRemote = {
  async call() {
    return { ok: false, code: 'E_UNSUPPORTED', explanation: 'this tool does not contact a remote' }
  },
}
