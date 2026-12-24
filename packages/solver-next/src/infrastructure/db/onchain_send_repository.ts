import { sha256 } from '@noble/hashes/sha2.js'
import { CSV_MARGIN } from '../../domain/contract/onchain_htlc.js'
import { RuleViolated, StaleSwap, SwapNotFound } from '../../domain/shared/error.js'
import type { SwapId } from '../../domain/shared/ids.js'
import { Duration, type Timestamp } from '../../domain/shared/time.js'
import { FactKind, LegState } from '../../domain/swap/leg.js'
import { FillRefusal, HaltReason } from '../../domain/swap/next_step.js'
import { Swap } from '../../domain/swap/swap.js'
import { SwapOutcome } from '../../domain/swap/swap_state.js'
import type { ClientLockupOutput } from '../../ports/arkade.js'
import type { SwapRepository } from '../../ports/swap_repository.js'
import { AdoptedOutputs } from '../legs/adopted_outputs.js'
import { LockupUnusable } from '../legs/from_arkade_reader.js'
import { HtlcUnusable } from '../legs/to_onchain_reader.js'
import { OnchainSendRowState, swapFromOnchainSendRow, type OnchainSendSwapRecord } from './onchain_send_row.js'
import { OnchainSendFailure } from './onchain_send_step.js'
import type { SqlConnection } from './sql_connection.js'

type Column = string | number | null

/** Every column a save to `send_onchain_swap` can change, as the table names them. */
interface Written {
  readonly state: string
  readonly updated_at: number
  readonly onchain_lockup_txid: string | null
  readonly onchain_lockup_vout: number | null
  readonly onchain_lockup_value: number | null
  readonly lockup_outpoints: string | null
  readonly fund_started_at: number | null
  readonly funding_txid: string | null
  readonly funding_vout: number | null
  readonly funding_confirmed_at: number | null
  readonly preimage: string | null
  readonly claim_ark_txid: string | null
  readonly onchain_refund_txid: string | null
  readonly refund_ark_txid: string | null
  readonly refund_outcome: string | null
  readonly failure_reason: string | null
}

/**
 * The columns a swap's version is made of. Left out: `updated_at` and the refund's txid, which the payout leg
 * saves on its own before it sends, between a load and the save that follows.
 */
const VERSIONED = [
  'state',
  'onchain_lockup_txid',
  'onchain_lockup_vout',
  'onchain_lockup_value',
  'lockup_outpoints',
  'fund_started_at',
  'funding_txid',
  'funding_vout',
  'funding_confirmed_at',
  'preimage',
  'claim_ark_txid',
  'refund_ark_txid',
  'refund_outcome',
  'failure_reason',
] as const satisfies readonly (keyof Written)[]

const HELD = [...VERSIONED, 'onchain_refund_txid'] as const satisfies readonly (keyof Written)[]
const WRITTEN = [...HELD, 'updated_at'] as const satisfies readonly (keyof Written)[]

type Stored = Written & Readonly<Record<string, Column>>

const RefundOutcome = { Pushed: 'pushed', External: 'external' } as const

/** The words clients and logs already see. A reason that needs figures the swap does not keep stays as it is. */
const FAILURE_WORDS: Partial<Record<string, string>> = {
  [LockupUnusable.KeyRotated]: OnchainSendFailure.KeyRotated,
  [HtlcUnusable.SpentByAnother]: OnchainSendFailure.ForeignSpend,
  [FillRefusal.SettleWindowTooShort]: OnchainSendFailure.RefundWindowClosing,
  [FillRefusal.RefundOpensTooLate]: OnchainSendFailure.LockupEndsTooSoon,
  [FillRefusal.DepositTakenElsewhere]: OnchainSendFailure.LockupTaken,
  [HaltReason.ClaimedWithoutPreimage]: OnchainSendFailure.ClaimingNoPreimage,
}
const CLAIM_FAILING = 'claim failing past the refund deadline'

const failureReasonOf = (reason: string): string => {
  if (reason.startsWith(HaltReason.SettleFailedRefundOpen)) {
    return `${CLAIM_FAILING}${reason.slice(HaltReason.SettleFailedRefundOpen.length)}`
  }
  return FAILURE_WORDS[reason] ?? reason
}

const numberOrNull = (value: Column | undefined): number | null =>
  value === null || value === undefined ? null : Number(value)
const textOrNull = (value: Column | undefined): string | null =>
  value === null || value === undefined ? null : String(value)

const refundDelayOf = (row: Stored): number | null => {
  const unifiedHtlc = textOrNull(row.unified_htlc)
  return unifiedHtlc === null ? null : ((JSON.parse(unifiedHtlc) as { refundDelay?: number }).refundDelay ?? null)
}

const recordOf = (row: Stored): OnchainSendSwapRecord => ({
  id: String(row.id),
  state: row.state as OnchainSendSwapRecord['state'],
  updatedAt: Number(row.updated_at),
  paymentHash: String(row.payment_hash),
  amountSats: Number(row.amount_sats),
  // A row quoted before there were fees has no payout of its own: it paid out the whole amount.
  payoutSats: numberOrNull(row.payout_sats) ?? Number(row.amount_sats),
  refundLocktime: Number(row.refund_locktime),
  htlcLocktime: Number(row.htlc_locktime),
  htlcRefundDelay: refundDelayOf(row),
  fundingConfirmedAt: numberOrNull(row.funding_confirmed_at),
  onchainLockupTxid: textOrNull(row.onchain_lockup_txid),
  onchainLockupVout: numberOrNull(row.onchain_lockup_vout),
  fundingTxid: textOrNull(row.funding_txid),
  fundingVout: numberOrNull(row.funding_vout),
  fundingTx: textOrNull(row.funding_tx),
  fundStartedAt: numberOrNull(row.fund_started_at),
  preimage: textOrNull(row.preimage),
  claimArkTxid: textOrNull(row.claim_ark_txid),
  onchainRefundTxid: textOrNull(row.onchain_refund_txid),
  onchainRefundPriorTxids: (textOrNull(row.onchain_refund_prior_txids) ?? '').split(' ').filter(Boolean),
  refundArkTxid: textOrNull(row.refund_ark_txid),
  refundOutcome: textOrNull(row.refund_outcome),
  failureReason: textOrNull(row.failure_reason),
  rfqId: textOrNull(row.rfq_id),
  contractVersion: textOrNull(row.contract_version),
})

/** The table has no revision column: the revision is a digest of the versioned columns. */
const revisionOf = (row: Written): number => {
  const columns = JSON.stringify(VERSIONED.map((column) => row[column]))
  return sha256(new TextEncoder().encode(columns))
    .subarray(0, 6)
    .reduce((revision, byte) => revision * 256 + byte, 0)
}

const STATE_OF_LEGS: Partial<Record<string, string>> = {
  [`${LegState.Pending}/${LegState.Pending}`]: OnchainSendRowState.Quoted,
  [`${LegState.Locked}/${LegState.Pending}`]: OnchainSendRowState.Funded,
  [`${LegState.Locked}/${LegState.Locking}`]: OnchainSendRowState.FundingOnchain,
  [`${LegState.Locked}/${LegState.Locked}`]: OnchainSendRowState.AwaitingClaim,
  [`${LegState.Locked}/${LegState.Claimed}`]: OnchainSendRowState.Claiming,
  [`${LegState.Claiming}/${LegState.Claimed}`]: OnchainSendRowState.Claiming,
  [`${LegState.Claimed}/${LegState.Claimed}`]: OnchainSendRowState.Claimed,
  [`${LegState.Locked}/${LegState.Refunding}`]: OnchainSendRowState.RefundingOnchain,
  [`${LegState.Locked}/${LegState.Refunded}`]: OnchainSendRowState.Refunded,
  [`${LegState.Refunded}/${LegState.Refunded}`]: OnchainSendRowState.Refunded,
}

const stateOf = (swap: Swap): string => {
  // The table has no state for a loss: it is left to a person, as every exposed failure is.
  if (swap.outcome !== null) {
    return swap.outcome === SwapOutcome.Refused ? OnchainSendRowState.Refused : OnchainSendRowState.Stuck
  }
  const state = STATE_OF_LEGS[`${swap.from.state}/${swap.to.state}`]
  if (state === undefined) {
    throw new RuleViolated(`send_onchain_swap has no state for swap ${swap.id}: ${swap.state}`)
  }
  return state
}

type Funding = Pick<Written, 'funding_txid' | 'funding_vout'>

const fundingOf = (swap: Swap): Funding | null => {
  const [txid, vout] = swap.to.fact(FactKind.Funding)?.split(':') ?? []
  if (txid === undefined) {
    return null
  }
  return { funding_txid: txid, funding_vout: vout === undefined ? null : Number(vout) }
}

type Adoption = Pick<
  Written,
  'onchain_lockup_txid' | 'onchain_lockup_vout' | 'onchain_lockup_value' | 'lockup_outpoints'
>

/** What stands at the lockup's address when a save has to write it down. */
type AtLockup = readonly ClientLockupOutput[]

const isSame = (a: { txid: string; vout: number }, b: { txid: string; vout: number }): boolean =>
  a.txid === b.txid && a.vout === b.vout

// Only the pass that adopts the lockup holds every output. Each is written with the batch expiry it stood under,
// which the refund of our HTLC is later priced against.
const adoptionOf = (adopted: AdoptedOutputs, atLockup: AtLockup): Adoption => {
  const outputs = adopted.outputs.map((output) => ({
    ...output,
    expiresAt: atLockup.find((standing) => isSame(standing, output))?.expiresAt,
  }))
  return {
    onchain_lockup_txid: outputs[0]?.txid ?? null,
    onchain_lockup_vout: outputs[0]?.vout ?? null,
    onchain_lockup_value: adopted.totalSats,
    lockup_outpoints: JSON.stringify(outputs),
  }
}

const adoptedBy = (swap: Swap, held: Written): AdoptedOutputs | null =>
  held.lockup_outpoints === null ? AdoptedOutputs.parse(swap.from.fact(FactKind.Funding)) : null

const isRefusedUnadopted = (swap: Swap, held: Written): boolean =>
  swap.outcome === SwapOutcome.Refused && held.state === OnchainSendRowState.Quoted

// A lockup refused before it was adopted is written with all it holds, so that every sat of it is handed back.
const lockupOf = (swap: Swap, held: Written, atLockup: AtLockup | null): Partial<Adoption> => {
  if (atLockup === null) {
    return {}
  }
  const adopted = adoptedBy(swap, held)
  if (adopted !== null) {
    return adoptionOf(adopted, atLockup)
  }
  const heldSats = atLockup.reduce((sum, output) => sum + output.value, 0)
  return heldSats > 0 ? { onchain_lockup_value: heldSats } : {}
}

// A delayed refund opens a fixed time after the funding confirmed, so the time it opens names when that was.
const confirmedAt = (swap: Swap, held: Stored): number | null => {
  const delay = refundDelayOf(held)
  const opensAt = swap.to.refundOpensAt
  const isFunded = swap.to.state === LegState.Locked || swap.to.state === LegState.Refunding
  if (held.funding_confirmed_at !== null || !delay || !isFunded || opensAt === null) {
    return held.funding_confirmed_at
  }
  return opensAt.minus(Duration.seconds(delay)).minus(CSV_MARGIN).toUnixSeconds()
}

// One-way in the table: once set it is never taken back.
const refundOutcomeOf = (swap: Swap, held: Written): string | null => {
  if (held.refund_outcome !== null || swap.from.state !== LegState.Refunded) {
    return held.refund_outcome
  }
  return swap.from.fact(FactKind.Refund) === null ? RefundOutcome.External : RefundOutcome.Pushed
}

/**
 * The row after the swap is saved over it. A column the swap has nothing to say about keeps what it holds:
 * a swap restored from a row forgets what its state does not vouch for, and saving must not erase that.
 */
const written = (swap: Swap, held: Stored, at: number, atLockup: AtLockup | null): Written => {
  const state = stateOf(swap)
  const isFundingStarted = held.state === OnchainSendRowState.Funded && state === OnchainSendRowState.FundingOnchain
  // While it is out the payout leg keeps the refund's txid; the one that confirmed is written here.
  const refunded = swap.to.state === LegState.Refunded ? swap.to.fact(FactKind.Refund) : null
  const next: Written = {
    ...held,
    state,
    ...lockupOf(swap, held, atLockup),
    fund_started_at: isFundingStarted ? swap.to.since.toUnixSeconds() : held.fund_started_at,
    ...fundingOf(swap),
    funding_confirmed_at: confirmedAt(swap, held),
    preimage: swap.preimage ?? held.preimage,
    claim_ark_txid: swap.from.fact(FactKind.Claim) ?? held.claim_ark_txid,
    onchain_refund_txid: refunded ?? held.onchain_refund_txid,
    refund_ark_txid: swap.from.fact(FactKind.Refund) ?? held.refund_ark_txid,
    refund_outcome: refundOutcomeOf(swap, held),
    failure_reason: swap.outcome === null ? held.failure_reason : failureReasonOf(swap.outcomeReason ?? ''),
  }
  const isUnchanged = HELD.every((column) => next[column] === held[column])
  return isUnchanged ? held : { ...next, updated_at: at }
}

const SELECT = 'SELECT * FROM send_onchain_swap WHERE id = ?'
const assignments = WRITTEN.map((column) => `${column} = ?`).join(', ')
const stillHeld = HELD.map((column) => `${column} IS ?`).join(' AND ')
const UPDATE = `UPDATE send_onchain_swap SET ${assignments} WHERE id = ? AND ${stillHeld}`
const INSERT_EVENT =
  'INSERT INTO send_onchain_swap_event (swap_id, at, from_state, to_state, detail) VALUES (?, ?, ?, ?, NULL)'

const restamped = (swap: Swap, row: Written): Swap => Swap.restore(swap.snapshot, revisionOf(row))

/** Swaps of the onchain send route, kept in the `send_onchain_swap` table production already has. */
export class OnchainSendRepository implements SwapRepository {
  constructor(
    private readonly sql: SqlConnection,
    private readonly now: () => Timestamp,
    /** Every output at the swap's lockup address right now, whatever it carries. */
    private readonly atLockup: (id: SwapId) => Promise<AtLockup>,
  ) {}

  async load(id: SwapId): Promise<Swap> {
    const row = await this.sql.get<Stored>(SELECT, [id])
    if (row === undefined) {
      throw new SwapNotFound(`no onchain send swap ${id}`)
    }
    return restamped(swapFromOnchainSendRow(recordOf(row)), row)
  }

  async save(swap: Swap): Promise<Swap> {
    const held = await this.sql.get<Stored>(SELECT, [swap.id])
    if (held === undefined || revisionOf(held) !== swap.version) {
      throw new StaleSwap(`onchain send swap ${swap.id} was changed since it was loaded`)
    }
    const shouldReadLockup = adoptedBy(swap, held) !== null || isRefusedUnadopted(swap, held)
    const next = written(swap, held, this.now().toUnixSeconds(), shouldReadLockup ? await this.atLockup(swap.id) : null)
    if (next === held) {
      return swap
    }
    // The row read above is what the update is conditional on, so a write in between is still a lost race.
    const values = [...WRITTEN.map((column) => next[column]), swap.id, ...HELD.map((column) => held[column])]
    const { changes } = await this.sql.run(UPDATE, values)
    if (changes !== 1) {
      throw new StaleSwap(`onchain send swap ${swap.id} was changed while it was saved`)
    }
    if (next.state !== held.state) {
      await this.sql.run(INSERT_EVENT, [swap.id, next.updated_at, held.state, next.state])
    }
    return restamped(swap, next)
  }
}
