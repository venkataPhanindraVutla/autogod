/** Graph or approval input that the executor will not run. The message is fixed so a secret in the payload cannot leak. */
export class ExecutorError extends Error {
  constructor(explanation: string) {
    super(explanation)
    this.name = 'ExecutorError'
  }
}
