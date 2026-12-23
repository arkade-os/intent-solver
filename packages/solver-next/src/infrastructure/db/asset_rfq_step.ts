import type { Decision } from '../../application/decide.js'
import { FactKind, LegState } from '../../domain/swap/leg.js'
import { StepKind, FILL_NEVER_SEEN, FillRefusal } from '../../domain/swap/next_step.js'
import type { Swap } from '../../domain/swap/swap.js'
import { SwapOutcome } from '../../domain/swap/swap_state.js'
import { DEPOSIT_SHORT } from '../../legs/from_offer/leg.js'
import { AssetRfqRowState } from './asset_rfq_row.js'

export const ASSET_QUOTE_EXPIRED_UNFUNDED = 'quote expired before the deposit was observed'
export const ASSET_FILL_OUTCOME_UNKNOWN = 'fill outcome unknown after restart; check the offer address'

const NOT_FILLED: Partial<Record<string, string>> = {
  [FillRefusal.QuoteExpired]: 'quote_expired',
  [FillRefusal.DepositNotLocked]: DEPOSIT_SHORT,
}

/** What one pass writes to the `asset_rfq_swap` row. The orchestrator has no planner: its words are the row's. */
export interface AssetRfqStep {
  /** Null when the pass writes nothing. `filling`: the fill is started. */
  readonly state: AssetRfqRowState | null
  readonly reason?: string
  /** The deposit the pass puts on record, as `txid:vout`. */
  readonly deposit?: string
}

const failed = (before: Swap, state: AssetRfqRowState, reason: string | null): AssetRfqStep => {
  if (reason === FILL_NEVER_SEEN) return { state, reason: ASSET_FILL_OUTCOME_UNKNOWN }
  if (reason === FillRefusal.QuoteExpired && before.from.state === LegState.Pending) {
    return { state, reason: ASSET_QUOTE_EXPIRED_UNFUNDED }
  }
  return { state, reason: `not filled: ${NOT_FILLED[reason ?? ''] ?? reason}` }
}

/** One pass in the words of the `asset_rfq_swap` row: what the pass recorded, or else the step it chose. */
export const assetRfqStep = (before: Swap, { swap, step }: Decision): AssetRfqStep => {
  const deposit = swap.from.fact(FactKind.Funding) ?? undefined
  if (swap.outcome !== before.outcome) {
    const state = swap.outcome === SwapOutcome.Refused ? AssetRfqRowState.Refused : AssetRfqRowState.Stuck
    return failed(before, state, swap.outcomeReason)
  }
  if (swap.from.state !== before.from.state) return { state: AssetRfqRowState.Funded, deposit }
  // The only move a pass records on the payout.
  const fillThatNeverLeftWasTakenBack = swap.to.state !== before.to.state
  if (fillThatNeverLeftWasTakenBack) return { state: AssetRfqRowState.Funded }
  switch (step.kind) {
    case StepKind.Fill:
      return { state: AssetRfqRowState.Filling, deposit }
    case StepKind.Refuse:
      return failed(before, AssetRfqRowState.Refused, step.reason)
    case StepKind.Stick:
      return failed(before, AssetRfqRowState.Stuck, step.reason)
    default:
      return { state: null }
  }
}
