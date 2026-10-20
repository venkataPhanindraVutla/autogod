import { lstat, readFile, realpath, stat } from 'node:fs/promises'

export interface StubStat {
  isFile(): boolean
  size: number
}

/** Filesystem calls the stubs are allowed to make. Tests can substitute this. */
export interface StubFs {
  realpath(target: string): Promise<string>
  lstat(target: string): Promise<StubStat>
  stat(target: string): Promise<StubStat>
  readFile(target: string, options?: { signal?: AbortSignal }): Promise<Buffer>
}

export const nodeFs: StubFs = {
  realpath,
  lstat,
  stat,
  readFile,
}
