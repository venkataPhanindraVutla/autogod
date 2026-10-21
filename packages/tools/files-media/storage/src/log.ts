import { createLogger } from '@omnis/shared'

let sink: (line: string) => void = () => {}

/**
 * The shared logger redacts before write. The sink stays replaceable so
 * tests can prove a file body never lands in a line. Default is a no-op.
 */
export const storageLog = createLogger((line) => sink(line))

export function setStorageLogSink(next: (line: string) => void): void {
  sink = next
}
