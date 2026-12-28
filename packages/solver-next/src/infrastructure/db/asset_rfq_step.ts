import type { Decision } from '../../application/route.js'
import { type Reason, ReasonCode } from '../../domain/shared/reason.js'
import { FactKind, LegState } from '../../domain/swap/leg.js'
import { StepKind } from '../../domain/swap/next_step.js'
import type { Swap } from '../../domain/swap/swap.js'
import { SwapOutcome } from '../../domain/swap/swap_state.js'
import { AssetRfqRowState } from './asset_rfq_row.js'
import { INSUFFICIENT_INVENTORY, MODEL_WORDS, modelWords } from './reason_words.js'

const NOT_FILLED: Partial<Record<ReasonCode, string>> = {
  [ReasonCode.DepositNotLocked]: MODEL_WORDS[ReasonCode.DepositShort],
}

export const AssetRfqFailure = {
  ShortDeposit: `not filled: ${MODEL_WORDS[ReasonCode.DepositShort]}`,
  ShortInventory: `not filled: ${INSUFFICIENT_INVENTORY}`,
} as const

/** What one pass writes to the `asset_rfq_swap` row. The orchestrator has no planner, so the row's own states are used. */
export interface AssetRfqStep {
  /** Null when the pass writes nothing. `filling`: the fill is started. */
  readonly state: AssetRfqRowState | null
  readonly reason?: string
  /** The deposit the pass puts on record, as `txid:vout`. */
  readonly deposit?: string
}

const failure = (before: Swap, state: AssetRfqRowState, reason: Reason | null): AssetRfqStep => {
  if (reason?.code === ReasonCode.FillNeverSeen) {
    return { state, reason: 'fill outcome unknown after restart; check the offer address' }
  }
  if (reason?.code === ReasonCode.QuoteExpired && before.from.state === LegState.Pending) {
    return { state, reason: 'quote expired before the deposit was observed' }
  }
  const why = reason === null ? null : (NOT_FILLED[reason.code] ?? modelWords(reason))
  return { state, reason: `not filled: ${why}` }
}

/** One pass in the words of the `asset_rfq_swap` row: what the pass recorded, or else the step it chose. */
export const assetRfqStep = (before: Swap, { swap, step }: Decision): AssetRfqStep => {
  const deposit = swap.from.fact(FactKind.Funding) ?? undefined
  if (swap.outcome !== before.outcome) {
    const state = swap.outcome === SwapOutcome.Refused ? AssetRfqRowState.Refused : AssetRfqRowState.Stuck
    return failure(before, state, swap.outcomeReason)
  }
  if (swap.from.state !== before.from.state) {
    return { state: AssetRfqRowState.Funded, deposit }
  }
  // The only move a pass records on the payout.
  const wasFillAborted = swap.to.state !== before.to.state
  if (wasFillAborted) {
    return { state: AssetRfqRowState.Funded }
  }
  switch (step.kind) {
    case StepKind.Fill:
      return { state: AssetRfqRowState.Filling, deposit }
    case StepKind.Refuse:
      return failure(before, AssetRfqRowState.Refused, step.reason)
    case StepKind.Halt:
      return failure(before, AssetRfqRowState.Stuck, step.reason)
    default:
      return { state: null }
  }
}
