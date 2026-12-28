import type { ValueOf } from './brand.js'

export const ErrorCode = {
  Invalid: 'invalid',
  IllegalTransition: 'illegal_transition',
  RuleViolated: 'rule_violated',
  StaleSwap: 'stale_swap',
  SwapNotFound: 'swap_not_found',
  UnknownRoute: 'unknown_route',
  FillBlocked: 'fill_blocked',
  SettleBlocked: 'settle_blocked',
  PreimageMismatch: 'preimage_mismatch',
  NothingSent: 'nothing_sent',
  FillPrepared: 'fill_prepared',
} as const

export type ErrorCode = ValueOf<typeof ErrorCode>

export abstract class DomainError extends Error {
  abstract readonly code: ErrorCode

  constructor(message: string) {
    super(message)
    this.name = new.target.name
  }
}

export class InvalidValue extends DomainError {
  readonly code = ErrorCode.Invalid
}

export class IllegalTransition extends DomainError {
  readonly code = ErrorCode.IllegalTransition
}

export class RuleViolated extends DomainError {
  readonly code = ErrorCode.RuleViolated
}

/** Another writer saved the swap first. Nothing was written over it: load it again. */
export class StaleSwap extends DomainError {
  readonly code = ErrorCode.StaleSwap
}

export class SwapNotFound extends DomainError {
  readonly code = ErrorCode.SwapNotFound
}

export class UnknownRoute extends DomainError {
  readonly code = ErrorCode.UnknownRoute
}

/** The rail will not take the fill and trying again cannot change that. The swap is left to a person. */
export class FillBlocked extends DomainError {
  readonly code = ErrorCode.FillBlocked
}

/** It is certain the call moved nothing. */
export class NothingSent extends DomainError {
  readonly code = ErrorCode.NothingSent
}

/** What the fill needs went on record and nothing was sent. A later pass sends it. */
export class FillPrepared extends DomainError {
  readonly code = ErrorCode.FillPrepared
}

/** A rail showed a preimage that does not open the hashlock of the swap. */
export class PreimageMismatch extends DomainError {
  readonly code = ErrorCode.PreimageMismatch
}

/** The deposit cannot be collected and trying again cannot change that. The swap is left to a person. */
export class SettleBlocked extends DomainError {
  readonly code = ErrorCode.SettleBlocked

  /** `claim` names a claim that did go out and must stay on record. */
  constructor(
    message: string,
    readonly claim: string | null = null,
  ) {
    super(message)
  }
}
