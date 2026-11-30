/** `invalid`: bad input or data. `illegal_move`: a leg asked to go where it cannot. `rule`: an act the rules refuse now. */
export type ErrorCode = 'invalid' | 'illegal_move' | 'rule'

export class DomainError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'DomainError'
  }
}
