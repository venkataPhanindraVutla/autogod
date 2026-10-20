/** Invalid taint input. The tracker does not treat a bad id as clean. */
export class TaintError extends Error {
  constructor(explanation: string) {
    super(explanation)
    this.name = 'TaintError'
  }
}
