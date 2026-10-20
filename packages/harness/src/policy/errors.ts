/** Invalid graph input. The engine does not skip the node or guess a tier. */
export class PolicyError extends Error {
  constructor(explanation: string) {
    super(explanation)
    this.name = 'PolicyError'
  }
}
