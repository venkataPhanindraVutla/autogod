/** Fixture input the runner will not accept. The message is fixed so a graph argument cannot leak. */
export class FixtureError extends Error {
  constructor(explanation: string) {
    super(explanation)
    this.name = 'FixtureError'
  }
}
