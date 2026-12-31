import { ErrorCode, IllegalTransition, InvalidValue, RuleViolated } from '../shared/error.js'
import type { SwapId } from '../shared/ids.js'
import type { LegState, Side } from './leg.js'
import type { SwapState } from './swap_state.js'

export class LegAmountNotPositive extends InvalidValue {
  readonly code = ErrorCode.LegAmountNotPositive

  constructor(readonly side: Side) {
    super(`${side} leg amount must be positive`)
  }
}

export class LegCannotMove extends IllegalTransition {
  readonly code = ErrorCode.LegCannotMove

  constructor(
    readonly side: Side,
    readonly from: LegState,
    readonly to: LegState,
    /** Null when the leg refuses the move itself, outside any swap. */
    readonly swapId: SwapId | null = null,
  ) {
    const move = `${side} leg cannot go ${from} -> ${to}`
    super(swapId === null ? move : `swap ${swapId}: ${move}`)
  }
}

export class FillNotStarted extends IllegalTransition {
  readonly code = ErrorCode.FillNotStarted

  constructor(
    readonly swapId: SwapId,
    readonly state: LegState,
  ) {
    super(`swap ${swapId}: to leg is ${state}, not locking`)
  }
}

export class NotStuck extends IllegalTransition {
  readonly code = ErrorCode.NotStuck

  constructor(
    readonly swapId: SwapId,
    readonly state: SwapState,
  ) {
    super(`swap ${swapId}: only a stuck swap is rearmed, this one is ${state}`)
  }
}

export class AlreadyEnded extends IllegalTransition {
  readonly code = ErrorCode.AlreadyEnded

  constructor(
    readonly swapId: SwapId,
    readonly state: SwapState,
  ) {
    super(`swap ${swapId}: already ${state}`)
  }
}

export class LegsMakeNoSense extends RuleViolated {
  readonly code = ErrorCode.LegsMakeNoSense

  constructor(
    readonly swapId: SwapId,
    readonly from: LegState,
    readonly to: LegState,
  ) {
    super(`swap ${swapId}: legs ${from}/${to} make no sense`)
  }
}

export class MoveBreaksLegs extends RuleViolated {
  readonly code = ErrorCode.MoveBreaksLegs

  constructor(
    readonly swapId: SwapId,
    readonly from: LegState,
    readonly to: LegState,
  ) {
    super(`swap ${swapId}: legs ${from}/${to} make no sense; fail the swap`)
  }
}

export class FillWithoutOutpoint extends RuleViolated {
  readonly code = ErrorCode.FillWithoutOutpoint

  constructor(
    readonly swapId: SwapId,
    readonly state: LegState,
  ) {
    super(`swap ${swapId}: to leg is ${state} with no funded outpoint recorded`)
  }
}

/** A row that pays out more than it takes in: no quote of ours made it, so no swap is made of it. */
export class PayoutExceedsDeposit extends RuleViolated {
  readonly code = ErrorCode.PayoutExceedsDeposit

  constructor(
    readonly depositSats: number,
    readonly payoutSats: number,
  ) {
    super(`a payout of ${payoutSats} sats exceeds its deposit of ${depositSats} sats`)
  }
}

export class NoRowState extends RuleViolated {
  readonly code = ErrorCode.NoRowState

  constructor(
    readonly table: string,
    readonly swapId: SwapId,
    readonly state: SwapState,
  ) {
    super(`${table} has no state for swap ${swapId}: ${state}`)
  }
}

export class NoWordForLegState extends RuleViolated {
  readonly code = ErrorCode.NoWordForLegState

  constructor(readonly state: LegState) {
    super(`no word for a to leg recorded as ${state}`)
  }
}

/** A row in a state no code of ours wrote is read, and never written over. */
export class RowStateUnknown extends RuleViolated {
  readonly code = ErrorCode.RowStateUnknown

  constructor(table: string, swapId: string, state: unknown) {
    super(`${table} ${swapId}: the row is in state ${String(state)}, which is not written over`)
  }
}
