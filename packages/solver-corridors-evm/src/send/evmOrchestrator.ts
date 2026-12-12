/**
 * The I/O shell for `arkade:BTC->ethereum:<token>`.
 *
 * Deliberately thin. Every decision that can lose funds lives in
 * {@link planEvmSend} as a pure function, so this module only observes, calls
 * the planner, and carries out what it says. That is the opposite split from the
 * onchain corridors, and the reason is testability: the ordering rules there can
 * only be exercised through fakes for a chain, a wallet and an emulator, while
 * here they are unit tests with no fixtures and this shell is left with nothing
 * to get subtly wrong.
 *
 * BROADCASTING IS INJECTED, not composed here. Turning an `EvmCall` into a mined
 * transaction needs a nonce source, a fee policy and a signer, and the nonce
 * source is PER ACCOUNT rather than per corridor - two corridors sharing one
 * solver key must share one nonce high-water mark or they will reissue each
 * other's nonces. Composing it here would make that impossible to share.
 */

import { planEvmSend, type EvmSendAction, type EvmSendObservation } from '@arkade-os/solver-core/core/evmSendPlan.js'
import { blocksForDuration, type EvmBlockCadence } from '@arkade-os/solver-rails-evm/evm/blockTime.js'
import {
  GasRiskBudgetExceeded,
  type EvmSendQuoteRecord,
  type EvmSendSwapRow,
  type EvmSendSwapStore,
} from '../db/evmSendSwaps.js'
import { sendLockFromRow } from '../evm/lockFromRow.js'
import {
  EvmClaimVerificationError,
  type EvmCall,
  type EvmHtlcBackend,
  type EvmTransactionOutcome,
  type TimelockHeight,
} from '@arkade-os/solver-core/ports/evm.js'
import { EVM_SEND_EXPOSED } from '@arkade-os/solver-core/core/evmSwapState.js'
import type { Erc20SwapLock } from '@arkade-os/solver-rails-evm/evm/erc20Swap.js'
import type { ArkadeOps } from '@arkade-os/solver-arkade/arkade/arkadeOps.js'
import type { UnrolledSpendRecord } from '@arkade-os/solver-arkade/arkade/unrolledSpend.js'
import {
  refundColumnsOnly,
  refundSweptLockupFor,
  sweptOpsFrom,
  type SweptLockupRefund,
} from '@arkade-os/solver-arkade/arkade/sweptLockupRefund.js'
import { provenDepth } from '@arkade-os/solver-rails-evm/evm/lockDepth.js'
import { AdmissionControl } from '@arkade-os/solver-core/core/admission.js'
import { capture, unwrap } from '@arkade-os/solver-core/util/capture.js'
import { QUOTE_RATE_LIMIT, QUOTE_RATE_WINDOW_SECONDS, RateLimiter } from '@arkade-os/solver-core/core/rateLimit.js'
import type { Limits } from '@arkade-os/solver-core/core/limits.js'
import { askApproval, type ApprovalCheck } from '@arkade-os/solver-core/core/approvalGate.js'
import { payoutSatsFor, type Fee } from '@arkade-os/solver-core/core/corridorPolicy.js'
import type { EvmGasCharge, EvmMarket, EvmToken } from '@arkade-os/solver-core/core/evmCorridorConfig.js'
import type { FetchPrice } from '@arkade-os/solver-core/price/feed.js'
import { convertAmount } from '@arkade-os/solver-core/core/priceFeed.js'
import {
  EVM_ORDER_MARGIN_SECONDS,
  evaluateEvmSendAcceptance,
  type EvmSendAcceptanceRefusal,
} from '@arkade-os/solver-core/core/evmSend.js'
import { arkadeAddressPkScript, clientFundedLockupScript } from '@arkade-os/solver-arkade/arkade/quoteLockup.js'
import { refundRecord, totalValue, type ArkadeClaimAttempt } from '@arkade-os/solver-arkade/arkade/wallet.js'
import { quoteCosignerKey } from '@arkade-os/solver-arkade/arkade/cosignerKey.js'
import { evmSendCovenantRowFor } from '../evm/covenantRow.js'
import { UniqueConstraintError } from '@arkade-os/solver-core/core/driver.js'
import { EvmPayoutFundingQuarantinedError } from '@arkade-os/solver-core/ports/evmPayoutFunding.js'
import { nowSeconds } from '@arkade-os/solver-core/util/poll.js'
import { guardedTick, sweep } from '@arkade-os/solver-core/util/sweep.js'
import { COLLATERAL_ALREADY_ASSIGNED, type ClaimCollateral } from '@arkade-os/solver-core/core/sendCollateral.js'
import { hex } from '@scure/base'
import {
  checkedActivationTxid,
  payoutFundingBinding,
  type EvmPayoutFundingAdapter,
  type EvmPayoutFundingMode,
} from './evmPayoutFunding.js'
import { evmClaimOutpoint, evmClaimProgress } from './evmArkadeDeps.js'

/** Signs and broadcasts one call, resolving to its transaction hash. */
export type EvmBroadcaster = (call: EvmCall) => Promise<string>

export interface EvmSendServiceDeps {
  store: EvmSendSwapStore
  gasRiskBudgetSats?: number
  evm: EvmHtlcBackend
  broadcast: EvmBroadcaster
  /** Optional external funding of the SAME quoted HTLC; never provider-status settlement. */
  payoutFunding?: EvmPayoutFundingAdapter
  /** Pause new intake while tick/recovery continue serving existing obligations. */
  acceptingQuotes?: () => boolean
  /** Is the client's Arkade lockup funded for the quoted amount? */
  eligibleArkadeCollateral(row: EvmSendSwapRow, claimBy: number): Promise<ArkadeClaimAttempt['inputs']>
  /** Claim the Arkade lockup with the revealed preimage; resolves to the Arkade txid. */
  submitArkadeClaim(
    row: EvmSendSwapRow,
    preimage: string,
    beforeSubmit: (attempt: ArkadeClaimAttempt) => Promise<void>,
    recoverOnly?: boolean,
  ): Promise<string | null>
  claimCollateral?: ClaimCollateral
  /** The lock as the contract keys it - built from the ROW, never from live config. */
  lockFor(row: EvmSendSwapRow): Erc20SwapLock
  /** `eth_blockNumber`: claim-scan floors and confirmations. */
  blockHeight(): Promise<number>
  /** `block.number`: the clock `evmTimeout` is set and compared in. */
  timelockHeight(): Promise<TimelockHeight>
  /**
   * The solver's own EVM address, 20 bytes.
   *
   * Needed to READ the allowance before locking. It must be the account the
   * broadcaster signs from, or the allowance read describes a different account
   * than the one the contract will pull from.
   */
  solverEvmAddress: Uint8Array
  /** The large-swap approval gate. Absent means no gate. @see core/approvalGate.ts */
  approvalGate?: ApprovalCheck

  // ---- quote-time only ------------------------------------------------------
  // Everything below is read when a quote is admitted and never again: the row
  // snapshots what it needs, and every later step rebuilds from the ROW. A
  // corridor repointed at a different contract, or an operator widening a
  // limit, must not change how a funded swap is settled.

  /** The Arkade side's keys, delays and destinations. */
  arkade: ArkadeOps
  /**
   * The shared reservation control — the SAME instance every other corridor
   * holds, or the cap it enforces is this corridor's alone.
   */
  admission: AdmissionControl
  /** Cap on the summed exposure across every corridor, not just this one. */
  maxExposedSats: number
  /** Sats riding on non-terminal rows everywhere. @see ops/pool.ts */
  totalCommitted(): Promise<number>
  /**
   * Every token this deployment serves on the send side, keyed by lowercase
   * address.
   *
   * A MAP, not a single token, because the store is one per DIRECTION —
   * `token_address` is a column, so one service drives every token's rows. A
   * single-token dep would have forced one service per token sharing a store,
   * which works and then quietly disagrees with itself about which rows are
   * "mine" during a sweep.
   */
  markets: ReadonlyMap<string, EvmSendMarket>
  /** Prove the selected token's canonical event traces before admitting a new quote. */
  assertClaimTraceSupport(tokenAddress: Uint8Array): Promise<void>
  fetchPrice: FetchPrice
  /** Chain facts the row snapshots so settlement never re-reads config. */
  chain: {
    contractAddress: string
    chainId: number
    minConfirmations: number
    minAgeSeconds: number
    /** `eth_blockNumber` cadence, for the claim-scan floor of a row whose lock height is unknown. */
    cadence: EvmBlockCadence
    /** `block.number` cadence, to convert the seconds deadline to a timelock. */
    timelockCadence: EvmBlockCadence
    /** How long the quoted rate binds, seconds. @see EvmChainConfig.quoteValiditySeconds */
    quoteValiditySeconds: number
    /** Optional override for the Arkade-after-EVM deadline margin. */
    orderMarginSeconds?: number
  }
  /** Every other corridor's store, so a payment hash live anywhere is spoken for. */
  peerStores?: readonly { findLiveByPaymentHash(hash: string): Promise<unknown> }[]
  /**
   * Quote-admission meter override, mostly for tests. Defaults to the house
   * limiter — the same quota the Lightning send leg runs.
   */
  quoteLimiter?: RateLimiter
  now?: () => number
  onTickError?: (id: string, error: unknown) => void
}

/** One served token's terms: what it is, what it costs, and where its price comes from. */
export interface EvmSendMarket {
  token: EvmToken
  market: EvmMarket
  /** This corridor's own bounds, already narrowed from the house limits. */
  limits: Limits
  /**
   * Optional inventory bound in the TOKEN's own atomic units — the knob that
   * stops being redundant exactly when the price has run away. Enforced at
   * quote time, not merely at lock.
   */
  tokenLimits?: { minUnits: bigint; maxUnits: bigint }
  fee: Fee
  gas?: EvmGasCharge
}

/** What a client asks for on `arkade:BTC->ethereum:<token>`. */
export interface EvmSendQuoteRequest {
  paymentHash: string
  /** Which served token the client wants paid in. Lowercase 0x. */
  tokenAddress: string
  /**
   * What the CLIENT gives, in sats.
   *
   * EXACT-IN ONLY, for now. On a same-asset corridor `amount_side: 'to'` is an
   * algebraic inverse of the fee; here the `to` leg is a different asset, so
   * exact-out means inverting the PRICE as well - and inverting a rate that is
   * fetched, rounded and directional is its own correctness problem rather than
   * a variation on this one. Refused by name (`exact_out_unsupported`) instead
   * of approximated.
   */
  amountSats: number
  /** Where the client claims the ERC20. */
  evmClaimAddress: string
  /** The client's Arkade address, for the covenant's refund destination. */
  refundAddress: string
  /** The client's own refund key - the `refundWithoutReceiver` leaf. */
  clientRefundPubkey: string
  /** The co-signer key the client derived with, x-only. Absent: the default. */
  emulatorPubkey?: string
  /**
   * The transport's requester identity (socket IP, relay author), for quote
   * admission control. Absent for operator-local callers, who are never
   * metered — the Lightning send leg's convention.
   */
  requesterKey?: string
  rfqId?: string
}

export type EvmSendQuoteRefusal =
  | EvmSendAcceptanceRefusal
  | 'exact_out_unsupported'
  | 'invalid_refund_address'
  | 'unsupported_emulator_pubkey'
  | 'fee_consumes_swap'
  | 'duplicate_swap'
  | 'provider_at_capacity'
  | 'payout_below_dust'
  | 'price_unavailable'
  | 'rate_limited'
  | 'unsupported_token'
  | 'execution_unavailable'

export type EvmSendQuoteOutcome =
  { accepted: true; swap: EvmSendSwapRow } | { accepted: false; reason: EvmSendQuoteRefusal }

export class EvmSendSwapService {
  private readonly inFlight = new Set<string>()
  private readonly lateLockReported = new Set<string>()
  private readonly pendingClaimReported = new Set<string>()
  private sweepInFlight: Promise<EvmSendSwapRow[]> | undefined
  private lockSequence: Promise<void> = Promise.resolve()
  private readonly admission: AdmissionControl
  private readonly quoteLimiter: RateLimiter

  constructor(private readonly deps: EvmSendServiceDeps) {
    if (Boolean(deps.payoutFunding?.prepareQuote) !== Boolean(deps.payoutFunding?.abandonQuote)) {
      throw new Error('quote preparation and abandonment must be configured together')
    }
    this.admission = deps.admission
    this.quoteLimiter = deps.quoteLimiter ?? new RateLimiter(QUOTE_RATE_LIMIT, QUOTE_RATE_WINDOW_SECONDS, this.now)
  }

  private get now(): () => number {
    return this.deps.now ?? nowSeconds
  }

  /**
   * Asked only from `locking_evm`, the one state where "the lock is absent" is
   * ambiguous. A failed read degrades to `false` as the other reads do — a node
   * that cannot answer is not evidence the lock failed.
   */
  private async lockReverted(row: EvmSendSwapRow): Promise<boolean> {
    if (row.state !== 'locking_evm' || row.evmLockTxid === null) return false
    try {
      return (await this.deps.evm.transactionOutcome(row.evmLockTxid)) === 'reverted'
    } catch (error) {
      this.deps.onTickError?.(row.id, error)
      return false
    }
  }

  /** Asked only from `refunding_evm`, and degraded as {@link lockReverted} is. */
  private async refundOutcome(row: EvmSendSwapRow): Promise<EvmTransactionOutcome> {
    if (row.state !== 'refunding_evm' || row.evmRefundTxid === null) return 'pending'
    try {
      return await this.deps.evm.transactionOutcome(row.evmRefundTxid)
    } catch (error) {
      this.deps.onTickError?.(row.id, error)
      return 'pending'
    }
  }

  /** Rule 9's proof, degraded as {@link refundOutcome} is - and that DIRECTION
   * is the safety: an unproven `true` buries a lock the client claimed. */
  private async refundLanded(row: EvmSendSwapRow): Promise<boolean> {
    if (row.state !== 'refunding_evm') return false
    const lock = this.deps.lockFor(row)
    try {
      // FROM THE TIMELOCK: the contract reverts `SwapNotTimedOut` below it, so
      // no Refund precedes it in ANY chain - no margin, unlike
      // below. `evm_timeout` also keys the lock and is write-once (not a
      // TRANSITION_COLUMN), so floor and lock identity cannot drift apart.
      return await this.deps.evm.findRefund(lock, lock.timelock)
    } catch (error) {
      this.deps.onTickError?.(row.id, error)
      return false
    }
  }

  /**
   * FROM THE LOCK, never back from the tip: a claim cannot precede the lock it
   * spends, so this holds however old the row gets, where a lookback window
   * stops covering the stuck rows the scan exists for.
   *
   * The margin is ASYMMETRIC in its error direction - too large costs scan time,
   * too small misses a claim in silence - so it wants a defensible upper bound.
   * Consensus orders Claim after lock within one chain view, leaving only the
   * skew between two RPC calls a load-balanced provider may serve from different
   * views; `minConfirmations` is the operator's declaration of settled depth.
   */
  private async claimScanFloor(row: EvmSendSwapRow, height: number): Promise<bigint> {
    const mined = row.evmLockTxid === null ? null : await this.deps.evm.transactionBlock(row.evmLockTxid)
    const floor = mined ?? this.rowCreationFloor(row, height)
    const margin = BigInt(row.minConfirmations)
    return floor > margin ? floor - margin : 0n
  }

  /**
   * The floor when the lock's own height is unreadable — a lost txid patch or a
   * pending broadcast, where genesis cost a whole-chain walk. The lock cannot
   * predate the row, and the tip less the most blocks `fastestSecondsPerBlock`
   * allows since `createdAt` is at or below the height the row was inserted at.
   */
  private rowCreationFloor(row: EvmSendSwapRow, height: number): bigint {
    const elapsed = this.now() - row.createdAt
    // A clock behind the row's own stamp bounds nothing, and clamping it to zero
    // would put the floor at the TIP - a silent miss where genesis is only slow.
    if (elapsed < 0) return 0n
    const blocks = BigInt(Math.ceil(elapsed / this.deps.chain.cadence.fastestSecondsPerBlock))
    const tip = BigInt(height)
    return tip > blocks ? tip - blocks : 0n
  }

  private eligibleCollateral(row: EvmSendSwapRow, clock: TimelockHeight): Promise<ArkadeClaimAttempt['inputs']> {
    const remaining = row.evmTimeout - clock
    const secondsPerBlock = this.deps.chain.timelockCadence.slowestSecondsPerBlock
    const proofTime = Math.max(row.minAgeSeconds, row.minConfirmations * this.deps.chain.cadence.slowestSecondsPerBlock)
    const claimBy = this.now() + Math.ceil(remaining * secondsPerBlock + proofTime)
    if (remaining <= 0 || !Number.isSafeInteger(claimBy) || claimBy >= row.refundLocktime) return Promise.resolve([])
    return this.deps.eligibleArkadeCollateral(row, row.refundLocktime)
  }

  private async collateralStillCovers(row: EvmSendSwapRow, clock: TimelockHeight): Promise<boolean> {
    const collateral = evmClaimProgress(row).collateral
    if (collateral === null) return false
    const adopted = new Map(collateral.map((input) => [evmClaimOutpoint(input), input.value]))
    const eligible = await this.eligibleCollateral(row, clock)
    const cover = eligible.filter((input) => adopted.get(evmClaimOutpoint(input)) === input.value)
    return totalValue(cover) >= row.amountSats
  }

  /**
   * Everything the planner needs, gathered before any decision is taken.
   *
   * Read in ONE pass on purpose: a planner shown the lock as present and the
   * preimage as absent from two different moments could conclude something that
   * was true of neither.
   */
  private async observe(row: EvmSendSwapRow): Promise<EvmSendObservation> {
    // RULE 4 is decided by the row alone, so an EVM read that fails must not withhold the claim.
    if (row.preimage !== null) {
      return {
        arkadeLockupFunded: false,
        evmLockPresent: false,
        evmLockReverted: false,
        evmRefundOutcome: 'pending',
        evmRefundLanded: false,
        evmLockConfirmations: 0,
        evmLockAgeSeconds: 0,
        preimage: row.preimage,
        nowSeconds: this.now(),
        evmTimelockHeight: null,
      }
    }
    const lock = this.deps.lockFor(row)
    const [present, height, clock, lockReverted, refundOutcome, refundLanded] = await Promise.all([
      this.deps.evm.isLocked(lock),
      this.deps.blockHeight(),
      this.deps.timelockHeight(),
      this.lockReverted(row),
      this.refundOutcome(row),
      this.refundLanded(row),
    ])
    // Scanned once WE HAVE LOCKED, never gated on `present`: the contract
    // deletes its flag on claim, so absence is exactly when a Claim exists.
    // Keyed on the state (its CAS precedes the broadcast), not `evmLockTxid`,
    // which is patched after it and so is null across a crash.
    // Captured because the depth probe below is awaited first, and for as long as it runs.
    const preimageP = capture(
      (async (): Promise<string | null> => {
        if (row.preimage !== null || !(EVM_SEND_EXPOSED as readonly string[]).includes(row.state)) return row.preimage
        // Reported and survived, as `provenDepth` treats its failed reads.
        try {
          const found = await this.deps.evm.findClaimPreimage(lock, await this.claimScanFloor(row, height), {
            minConfirmations: row.minConfirmations,
            minAgeSeconds: row.minAgeSeconds,
            nowSeconds: this.now(),
          })
          return found === null ? null : Buffer.from(found).toString('hex')
        } catch (error) {
          if (error instanceof EvmClaimVerificationError) throw error
          this.deps.onTickError?.(row.id, error)
          return null
        }
      })(),
    )
    // PROVEN depth, not assumed. Ask the contract whether this lock was already
    // there `minConfirmations` blocks back; if it was, it is at least that
    // deep, and the probe block's own timestamp bounds its age from below.
    // Costs two reads, and only while the lock is present at all.
    const depth = await provenDepth(
      this.deps.evm,
      lock,
      { present, height, minConfirmations: row.minConfirmations, nowSeconds: this.now() },
      // A node that has pruned the probe height cannot answer, and that is
      // not the same as the lock being absent — reported so a stall has a
      // reason an operator can read.
      (error) => this.deps.onTickError?.(row.id, error),
    )
    return {
      arkadeLockupFunded:
        (row.state === 'quoted' || row.state === 'funded') &&
        totalValue(await this.eligibleCollateral(row, clock)) >= row.amountSats,
      evmLockPresent: present,
      evmLockReverted: lockReverted,
      evmRefundOutcome: refundOutcome,
      evmRefundLanded: refundLanded,
      // MEASURED by `provenDepth`, never the row's own thresholds fed back:
      // zero for an absent or unproven lock, so it cannot advance.
      evmLockConfirmations: depth.confirmations,
      evmLockAgeSeconds: depth.ageSeconds,
      preimage: unwrap(await preimageP),
      nowSeconds: this.now(),
      evmTimelockHeight: clock,
    }
  }

  private async ensurePayoutFunding(row: EvmSendSwapRow, mode: EvmPayoutFundingMode): Promise<void> {
    const adapter = this.deps.payoutFunding
    if (adapter === undefined) return
    const binding = payoutFundingBinding(adapter.identity, row, this.deps.lockFor(row))
    const [blockHeight, timelockHeight] = await Promise.all([this.deps.blockHeight(), this.deps.timelockHeight()])
    const cover =
      mode !== 'recover' &&
      (await this.collateralStillCovers(row, timelockHeight)) &&
      (!this.deps.claimCollateral || (await this.deps.claimCollateral(row)))
    if (mode === 'start' && (!cover || this.now() >= row.validUntil)) {
      await this.deps.store.fail(row.id, 'locking_evm', 'collateral or quote window changed before payout')
      return
    }
    const result = await adapter.ensure(
      {
        binding,
        nowSeconds: this.now(),
        blockHeight,
        timelockHeight,
      },
      !cover && mode === 'reconcile' ? 'recover' : mode,
    )
    const txid = checkedActivationTxid(result)
    if (txid !== undefined) {
      const current = await this.deps.store.get(row.id)
      if (current.evmLockTxid !== null && current.evmLockTxid.toLowerCase() !== txid) {
        throw new Error(`payout funding changed activation transaction for ${row.id}`)
      }
      if (current.evmLockTxid === null) await this.deps.store.patch(row.id, { evm_lock_txid: txid })
    }
  }

  /** One step. Returns true when the row moved, so the caller can try again. */
  private async step(row: EvmSendSwapRow): Promise<boolean> {
    if (row.state === 'claiming') {
      const progress = evmClaimProgress(row)
      if (totalValue(progress.collected) >= row.amountSats) {
        this.pendingClaimReported.delete(row.id)
        await this.deps.store.transition(row.id, 'claiming', 'claimed')
        return false
      }
      if (row.preimage !== null && this.now() >= row.refundLocktime) {
        const recovered = progress.pending === null ? 'waiting' : await this.claimLockup(row, row.preimage, true)
        if (recovered === 'advanced') return true
        if (Object.keys(progress.unrolled).length > 0) {
          const unrolled = await this.claimUnrolledLockup(row, row.preimage, true)
          if (unrolled !== 'none') return unrolled === 'advanced'
        }
        if (recovered === 'unavailable') return false
        if (progress.pending !== null) {
          if (await this.deps.arkade.hasCompetingClaim?.(progress.pending)) {
            const next = JSON.stringify({ ...progress, pending: null })
            return this.deps.store.saveClaimProgress(row.id, row.claimProgress, next)
          }
          if (!this.pendingClaimReported.has(row.id)) {
            this.pendingClaimReported.add(row.id)
            this.deps.onTickError?.(
              row.id,
              new Error('Arkade claim receipt remains unresolved after the refund deadline'),
            )
          }
          return false
        }
      }
    }
    this.pendingClaimReported.delete(row.id)
    let seen = await this.observe(row)
    let action: EvmSendAction = planEvmSend(row, seen)
    // Provider downtime must not withhold a chain-proven payout or revealed preimage.
    if (
      this.deps.payoutFunding !== undefined &&
      row.state === 'locking_evm' &&
      action.do === 'wait' &&
      !seen.evmLockPresent
    ) {
      await this.ensurePayoutFunding(row, 'reconcile')
      row = await this.deps.store.get(row.id)
      seen = await this.observe(row)
      action = planEvmSend(row, seen)
    }
    const { store } = this.deps
    // A provider/receiver recovery is not an HTLC refund against a nonexistent lock.
    if (this.deps.payoutFunding !== undefined && action.do === 'refund_evm' && !seen.evmLockPresent) {
      let recoveryError: unknown
      try {
        await this.ensurePayoutFunding(row, 'recover')
      } catch (error) {
        recoveryError = error
        this.deps.onTickError?.(row.id, error)
      }
      const current = await store.get(row.id)
      // Stuck frees quote capacity while keeping the late-lock watch and avoiding refused-row refunds.
      await store.fail(
        current.id,
        current.state,
        recoveryError === undefined
          ? 'no EVM lock is proven; provider recovery remains in its independent ledger'
          : 'provider recovery failed without a proven EVM lock; independent ledger retained',
      )
      return false
    }
    switch (action.do) {
      case 'wait':
        return false

      case 'refuse':
        await store.transition(row.id, row.state, 'refused', { failure_reason: action.reason })
        return false

      case 'stick':
        await store.fail(row.id, row.state, action.reason)
        return false

      case 'lock_evm': {
        // Allowance belongs to the account, so another row must not approve between these calls.
        const locking = this.lockSequence.then(async () => {
          const current = await store.get(row.id)
          if (planEvmSend(current, await this.observe(current)).do !== 'lock_evm') return true
          // Operator approval (not the ERC20 one below) precedes exposure; `planEvmSend`
          // refuses past the quote deadline, so an unanswered hold still terminates.
          if (!(await askApproval(this.deps.approvalGate, current.id, current.amountSats))) return false
          const collateral = await this.eligibleCollateral(current, await this.deps.timelockHeight())
          if (totalValue(collateral) < current.amountSats) return false
          if (this.now() >= current.validUntil) return true
          const stipend =
            current.claimGasWei !== undefined && /^[1-9]\d{0,77}$/.test(current.claimGasWei)
              ? BigInt(current.claimGasWei)
              : 0n
          if (
            current.claimGasWei !== undefined &&
            (stipend === 0n ||
              stipend >= 1n << 256n ||
              this.deps.payoutFunding !== undefined ||
              hex.encode(this.deps.lockFor(current).refundAddress) !== hex.encode(this.deps.solverEvmAddress))
          ) {
            await store.transition(current.id, current.state, 'refused', {
              failure_reason: 'claim gas funding unavailable',
            })
            return false
          }
          if (this.deps.payoutFunding !== undefined) {
            payoutFundingBinding(this.deps.payoutFunding.identity, current, this.deps.lockFor(current))
          }
          if (this.deps.claimCollateral && !(await this.deps.claimCollateral(current))) {
            await store.transition(current.id, current.state, 'refused', {
              failure_reason: COLLATERAL_ALREADY_ASSIGNED,
            })
            return false
          }
          // Exposure precedes even the approval, preserving recovery after a crash.
          await store.transition(current.id, current.state, 'locking_evm', {
            claim_progress: JSON.stringify({ ...evmClaimProgress(current), collateral }),
          })
          if (this.deps.payoutFunding !== undefined) {
            await this.ensurePayoutFunding(await store.get(current.id), 'start')
            return true
          }
          const lock = this.deps.lockFor(current)
          const allowance = await this.deps.evm.allowance(lock.tokenAddress, this.deps.solverEvmAddress)
          const calls = stipend
            ? this.deps.evm.lockCalls(lock, allowance, stipend)
            : this.deps.evm.lockCalls(lock, allowance)
          if (calls.length === 0) {
            throw new Error(`lockCalls returned no calls for swap ${current.id}; the lock call is never optional`)
          }
          if (calls.some((call, index) => (call.value ?? 0n) !== (index === calls.length - 1 ? stipend : 0n))) {
            await store.transition(current.id, 'locking_evm', 'refused', {
              failure_reason: 'unexpected native value in lock sequence',
            })
            return false
          }
          // A refused swap can still have paid approval gas before the final coverage check.
          for (const approve of calls.slice(0, -1)) await this.deps.broadcast(approve)
          const locked = await store.get(current.id)
          if (
            !(await this.collateralStillCovers(locked, await this.deps.timelockHeight())) ||
            this.now() >= current.validUntil
          ) {
            // Only the native dispatch owner reaches here, before the first lock submission.
            await store.transition(current.id, 'locking_evm', 'refused', {
              failure_reason: 'collateral or quote window changed before payout',
            })
            return false
          }
          const txid = await this.deps.broadcast(calls[calls.length - 1]!)
          // The last call is the lock; its receipt, not approval's, proves the payout.
          await store.patch(current.id, { evm_lock_txid: txid })
          return true
        })
        this.lockSequence = locking.then(
          () => {},
          () => {},
        )
        return locking
      }

      case 'await_claim':
        await store.transition(row.id, row.state, 'awaiting_claim')
        return true

      case 'claim_arkade': {
        // PREIMAGE PERSISTED FIRST. It is the money: a crash after claiming but
        // before recording it loses the one secret that makes the lockup
        // spendable, and no amount of chain reading recovers it once the Claim
        // event has aged out of the scan window.
        const current = row.state === 'claiming' ? row : await store.get(row.id)
        if (current.state !== 'claiming') {
          await store.transition(row.id, current.state, 'claiming', { preimage: action.preimage })
        }
        return (await this.claimLockup(await store.get(row.id), action.preimage)) === 'advanced'
      }

      case 'refund_evm': {
        // Already there on the resend path; a self-transition would log a lie.
        if (row.state !== 'refunding_evm') await store.transition(row.id, row.state, 'refunding_evm')
        const txid = await this.deps.broadcast(this.deps.evm.refundCall(this.deps.lockFor(row)))
        // CLAIMED, not patched: with no state CAS this column serialises us.
        // Losing is the only trace of a double send - ours is out, unnamed.
        if (!(await store.claimRefundTxid(row.id, txid))) {
          this.deps.onTickError?.(row.id, new Error(`refund ${txid} broadcast after another instance recorded one`))
        }
        // A receipt for a transaction sent this instant is guaranteed empty.
        return false
      }

      case 'record_refund':
        await store.transition(row.id, 'refunding_evm', 'refunded')
        return false
    }
  }

  private async claimLockup(
    row: EvmSendSwapRow,
    preimage: string,
    recoverOnly?: boolean,
  ): Promise<'advanced' | 'waiting' | 'unavailable'> {
    const { store } = this.deps
    let saved = row.claimProgress
    const progress = evmClaimProgress(row)
    const beforeSubmit = async (attempt: ArkadeClaimAttempt) => {
      if (progress.pending !== null) throw new Error('an Arkade claim is already pending')
      const previous = progress.collected.map(evmClaimOutpoint)
      const proposed = attempt.inputs.map(evmClaimOutpoint)
      const adopted =
        progress.collateral && new Map(progress.collateral.map((input) => [evmClaimOutpoint(input), input.value]))
      if (
        !attempt.txid ||
        proposed.length === 0 ||
        new Set([...previous, ...proposed]).size !== previous.length + proposed.length ||
        attempt.inputs.some(
          (input) =>
            !Number.isSafeInteger(input.value) ||
            input.value <= 0 ||
            (adopted !== null && adopted.get(evmClaimOutpoint(input)) !== input.value),
        )
      ) {
        throw new Error('Arkade claim has invalid or already collected inputs')
      }
      const next = JSON.stringify({ ...progress, pending: attempt })
      if (!(await store.saveClaimProgress(row.id, saved, next))) throw new Error('Arkade claim progress changed')
      saved = next
      progress.pending = attempt
    }
    let txid: string | null
    try {
      txid = await this.deps.submitArkadeClaim(row, preimage, beforeSubmit, recoverOnly)
    } catch (error) {
      if (!recoverOnly) throw error
      this.deps.onTickError?.(row.id, error)
      return 'unavailable'
    }
    if (txid === null) {
      return !recoverOnly && (await this.claimUnrolledLockup(row, preimage)) === 'advanced' ? 'advanced' : 'waiting'
    }
    if (progress.pending?.txid !== txid) throw new Error('Arkade claim receipt does not match the recorded attempt')
    const collected = [...progress.collected, ...progress.pending.inputs]
    for (const input of progress.pending.inputs) delete progress.unrolled[evmClaimOutpoint(input)]
    const next = JSON.stringify({ ...progress, collected, pending: null })
    return (await store.saveClaimProgress(row.id, saved, next, txid)) ? 'advanced' : 'waiting'
  }

  private async claimUnrolledLockup(
    row: EvmSendSwapRow,
    preimage: string,
    recoverOnly = false,
  ): Promise<'advanced' | 'pending' | 'none'> {
    const { arkade, store } = this.deps
    if (!arkade.claimUnrolled || !arkade.findLockupOutpoints) return 'none'
    let saved = row.claimProgress
    const progress = evmClaimProgress(row)
    const candidates = new Map(Object.entries(progress.unrolled).map(([key, { input }]) => [key, input]))
    const settled = new Set(progress.collected.map(evmClaimOutpoint))
    const adopted =
      progress.collateral && new Map(progress.collateral.map((input) => [evmClaimOutpoint(input), input.value]))
    if (!recoverOnly) {
      for (const coin of await arkade.findLockupOutpoints(row.pkScript)) {
        const key = evmClaimOutpoint(coin)
        const value = adopted === null ? coin.value : adopted.get(key)
        if (coin.unrolled && !settled.has(key) && value !== undefined && Number.isSafeInteger(value) && value > 0) {
          candidates.set(key, { txid: coin.txid, vout: coin.vout, value })
        }
      }
    }
    let advanced = false
    for (const [key, input] of candidates) {
      const persist = async () => {
        const next = JSON.stringify(progress)
        if (next === saved) return
        if (!(await store.saveClaimProgress(row.id, saved, next))) throw new Error('Arkade claim progress changed')
        saved = next
      }
      const record = progress.unrolled[key]?.record ?? null
      const keep = async (record: UnrolledSpendRecord) => {
        progress.unrolled[key] = { input, record }
        await persist()
      }
      const step = await arkade.claimUnrolled(evmSendCovenantRowFor(row), input, record, keep, preimage)
      if (step.kind === 'pending') {
        await keep(step.record)
      } else if (step.kind !== 'waiting') {
        delete progress.unrolled[key]
        if (step.kind === 'confirmed') {
          progress.collected.push(input)
          if (progress.pending?.inputs.some((candidate) => evmClaimOutpoint(candidate) === key)) {
            progress.pending = null
          }
          advanced = true
        }
        await persist()
      }
    }
    return advanced ? 'advanced' : Object.keys(progress.unrolled).length > 0 ? 'pending' : 'none'
  }

  /**
   * Admit a swap, or refuse it by name.
   *
   * Mirrors `OnchainSendSwapService.quote` in shape, and differs in the two
   * places this corridor differs: the deadlines are derived the other way round
   * (@see evaluateEvmSendAcceptance) and the payout is in a DIFFERENT ASSET, so
   * a price is fetched rather than a fee merely subtracted.
   *
   * Everything the row keeps is snapshotted here. A later step that re-read
   * config would derive a different swap key or a different script the moment an
   * operator changed anything, and neither failure is visible until the money is
   * already locked.
   */
  async quote(request: EvmSendQuoteRequest): Promise<EvmSendQuoteOutcome> {
    const { store, arkade, chain } = this.deps
    if (this.deps.acceptingQuotes?.() === false) return { accepted: false, reason: 'provider_at_capacity' }
    if (request.requesterKey !== undefined) {
      if (await store.findLiveByPaymentHash(request.paymentHash)) return { accepted: false, reason: 'duplicate_swap' }
      if (!this.quoteLimiter.take(request.requesterKey)) return { accepted: false, reason: 'rate_limited' }
    }
    // Refused by name rather than falling through to a default: a client that
    // named a token this deployment does not serve should hear that, not get a
    // quote priced off somebody else's feed.
    const served = this.deps.markets.get(request.tokenAddress.toLowerCase())
    if (served === undefined) return { accepted: false, reason: 'unsupported_token' }
    const { token, market, limits, fee } = served
    const stipend = served.gas?.claimGasWei
    if (
      stipend !== undefined &&
      (stipend <= 0n ||
        stipend >= 1n << 256n ||
        this.deps.payoutFunding !== undefined ||
        this.deps.gasRiskBudgetSats === undefined)
    )
      return { accepted: false, reason: 'execution_unavailable' }

    const refundPkScript = arkadeAddressPkScript(request.refundAddress, arkade.hrp, null)
    if (refundPkScript === null) return { accepted: false, reason: 'invalid_refund_address' }
    const emulatorPubkey = await quoteCosignerKey(arkade, request.emulatorPubkey)
    if (emulatorPubkey === null) return { accepted: false, reason: 'unsupported_emulator_pubkey' }

    const nowSeconds = this.now()
    const acceptance = evaluateEvmSendAcceptance({
      amountSats: request.amountSats,
      limits,
      unilateralClaimDelay: arkade.delays.unilateralClaimDelay,
      nowSeconds,
      orderMarginSeconds: chain.orderMarginSeconds,
    })
    if (!acceptance.accept) return { accepted: false, reason: acceptance.reason }

    // The client locks the full give; the solver pays out the give MINUS this
    // corridor's fee, converted into the token. `payoutSatsFor` does not clamp,
    // so a payout at or below zero is "the fee ate the swap" and is refused by
    // its own name rather than folded into an out-of-range answer.
    const payoutSats = payoutSatsFor(request.amountSats, fee)
    if (payoutSats <= 0) return { accepted: false, reason: 'fee_consumes_swap' }

    // `nowSeconds` is already fixed, so this height is not sampled later than before.
    const tipP = this.deps.timelockHeight()
    const traceP = capture(this.deps.assertClaimTraceSupport(hex.decode(token.address.slice(2))))
    // Seconds -> HEIGHT, floored on the SLOWEST cadence ("setting our own
    // timelock", blockTime.ts) so the refund opens no later than sized. The row
    // stores the height: the contract keys the lock by exactly this timelock.
    const evmTimeoutHeight =
      (await tipP) + Number(blocksForDuration(acceptance.evmTimeout - nowSeconds, chain.timelockCadence))
    // The quote binds for the configured window, NOT until the refund locktime:
    // every second past it is an unhedged option on a live pair (rfq-protocol.md
    // §5). Snapshotted onto the row so a later config change can neither
    // reprice a live quote nor resurrect an expired one.
    const validUntil = nowSeconds + chain.quoteValiditySeconds

    const spokenFor = await Promise.all([
      store.findLiveByPaymentHash(request.paymentHash),
      ...(this.deps.peerStores ?? []).map((peer) => peer.findLiveByPaymentHash(request.paymentHash)),
    ])
    if (spokenFor.some(Boolean)) return { accepted: false, reason: 'duplicate_swap' }

    const trace = await traceP
    if (!trace.ok) {
      this.deps.onTickError?.(request.paymentHash, trace.error)
      return { accepted: false, reason: 'execution_unavailable' }
    }

    // PRICED AT QUOTE TIME, and the figure is persisted rather than recomputed:
    // once the client has locked, the rate that priced their payout is a fact
    // whatever the feed says later. A feed that is down refuses the quote rather
    // than guessing - there is no last-known-good here on purpose, because a
    // stale rate is how a solver is arbitraged.
    let evmAmount: bigint
    try {
      const price = await this.deps.fetchPrice(market.priceFeed, market.pricePath)
      // ROUNDED DOWN: the solver is paying this out, so a sub-unit remainder
      // stays with the solver rather than being given away on every swap.
      evmAmount = convertAmount({
        baseAmount: BigInt(payoutSats),
        price,
        baseDecimals: 8,
        quoteDecimals: token.decimals,
        rounding: 'down',
      })
    } catch {
      return { accepted: false, reason: 'price_unavailable' }
    }
    if (evmAmount <= 0n) return { accepted: false, reason: 'payout_below_dust' }
    // The inventory bound, in the token's own units, enforced at QUOTE time —
    // the sats bound above is width-limited and reads generous precisely when
    // the price has run away; this is the knob that still refuses then.
    if (
      served.tokenLimits !== undefined &&
      (evmAmount < served.tokenLimits.minUnits || evmAmount > served.tokenLimits.maxUnits)
    ) {
      return { accepted: false, reason: 'amount_out_of_range' }
    }

    // RESERVED, not merely observed: a swap is invisible to `totalCommitted()` until its row lands, and
    // `reserve` claims in one serialised step so a concurrent quote sees this one. Taken after the price
    // fetch so no headroom is held across the feed's round trip, but before `prepareQuote`, so a quote
    // the cap refuses never reserves provider liquidity it would have to abandon.
    const reservation = await this.admission.reserve(
      request.amountSats,
      this.deps.totalCommitted,
      this.deps.maxExposedSats,
    )
    if (reservation === null) return { accepted: false, reason: 'provider_at_capacity' }

    try {
      const serverKey = hex.decode(arkade.serverPubkey)
      const id = crypto.randomUUID()
      // Constructed from parts rather than through `covenantScriptFromRow`: that
      // helper rebuilds a script from a row that already carries its `pkScript`,
      // and here the pkScript is what we are deriving. The field mapping is the
      // one `evmSendCovenantRowFor` uses in the other direction — the SOLVER is
      // the receiver on this leg, because the solver claims the client's sats.
      const arkadeScript = clientFundedLockupScript(
        { ...arkade, emulatorPubkey },
        {
          paymentHash: request.paymentHash,
          refundLocktime: acceptance.refundLocktime,
          delays: arkade.delays,
          clientRefundPubkey: request.clientRefundPubkey,
          refundPkScript,
        },
      )

      const candidate: EvmSendQuoteRecord = {
        id,
        paymentHash: request.paymentHash,
        amountSats: request.amountSats,
        payoutSats,
        evmAmount: evmAmount.toString(),
        ...(served.gas && { solverGasSats: served.gas.feeSats }),
        ...(stipend !== undefined && { claimGasWei: stipend.toString() }),
        tokenAddress: token.address,
        evmContractAddress: chain.contractAddress,
        evmChainId: chain.chainId,
        // A block height, never seconds — the conversion above is the only
        // place the two domains meet.
        evmTimeout: evmTimeoutHeight,
        validUntil,
        minConfirmations: chain.minConfirmations,
        minAgeSeconds: chain.minAgeSeconds,
        evmClaimAddress: request.evmClaimAddress,
        // THE SOLVER'S OWN ADDRESS, never the client's. This is the field the
        // contract stores as `refundAddress`, and `encodeRefund` does NOT carry
        // it in calldata — its signature is five arguments and the contract
        // takes the refunder from `msg.sender`. So the key the solver's own
        // refund computes uses the SOLVER's address; a row that stored the
        // client's would key the lock to a swap the solver cannot address.
        //
        // The refund would revert, and worse: the client, being the stored
        // refundAddress, could call `refund` itself and take the solver's
        // tokens the moment the timeout matured. Every send swap that expired
        // without a preimage would be a total loss.
        evmRefundAddress: hex.encode(this.deps.solverEvmAddress),
        refundLocktime: acceptance.refundLocktime,
        providerPubkey: arkade.providerPubkey,
        serverPubkey: arkade.serverPubkey,
        claimDelay: arkade.delays.unilateralClaimDelay,
        refundDelay: arkade.delays.unilateralRefundDelay,
        refundWithoutReceiverDelay: arkade.delays.unilateralRefundWithoutReceiverDelay,
        pkScript: hex.encode(arkadeScript.pkScript),
        lockupAddress: arkadeScript.address(arkade.hrp, serverKey).encode(),
        refundPkScript: hex.encode(refundPkScript),
        emulatorPubkey,
        clientRefundPubkey: request.clientRefundPubkey,
        receiverPkScript: arkade.receiverPkScript,
        nonInteractiveParameters: true,
        rfqId: request.rfqId ?? null,
      }
      const funding = this.deps.payoutFunding
      let preparedBinding: ReturnType<typeof payoutFundingBinding> | undefined
      try {
        if (funding?.prepareQuote) {
          preparedBinding = payoutFundingBinding(funding.identity, candidate, sendLockFromRow(candidate))
          try {
            const [blockHeight, timelockHeight] = await Promise.all([
              this.deps.blockHeight(),
              this.deps.timelockHeight(),
            ])
            const prepared = await funding.prepareQuote({
              binding: preparedBinding,
              nowSeconds: this.now(),
              blockHeight,
              timelockHeight,
              tokenDecimals: token.decimals,
              orderMarginSeconds: chain.orderMarginSeconds ?? EVM_ORDER_MARGIN_SECONDS,
              quoteValiditySeconds: chain.quoteValiditySeconds,
            })
            if (prepared) {
              const end = this.now()
              if (
                !Number.isSafeInteger(prepared.validUntil) ||
                prepared.validUntil <= end ||
                prepared.validUntil > end + chain.quoteValiditySeconds ||
                prepared.validUntil >= candidate.refundLocktime
              ) {
                throw new Error('invalid prepared quote expiry')
              }
              candidate.validUntil = prepared.validUntil
              preparedBinding = payoutFundingBinding(funding.identity, candidate, sendLockFromRow(candidate))
            } else if (candidate.validUntil <= this.now()) {
              throw new Error('prepared quote expired')
            }
          } catch (error) {
            this.deps.onTickError?.(candidate.id, error)
            return { accepted: false, reason: 'execution_unavailable' }
          }
        }
        const swap = await store.insertQuote(candidate, this.deps.gasRiskBudgetSats)
        preparedBinding = undefined
        return { accepted: true, swap }
      } catch (error) {
        if (error instanceof GasRiskBudgetExceeded) return { accepted: false, reason: 'provider_at_capacity' }
        if (error instanceof UniqueConstraintError) {
          return { accepted: false, reason: 'duplicate_swap' }
        }
        throw error
      } finally {
        if (preparedBinding && funding?.abandonQuote) {
          try {
            await funding.abandonQuote(preparedBinding)
          } catch (error) {
            this.deps.onTickError?.(candidate.id, error)
          }
        }
      }
    } finally {
      reservation.release()
    }
  }

  /**
   * Drive one swap as far as it will go. Guarded against re-entry: the watch
   * loop and an operator command can both reach this, and the store's
   * from-state guard would catch a double step only as a thrown error.
   */
  tick(id: string): Promise<EvmSendSwapRow> {
    return guardedTick(id, this.inFlight, this.deps.store, async (row) => {
      try {
        return await this.step(row)
      } catch (error) {
        if (!(error instanceof EvmPayoutFundingQuarantinedError)) throw error
        const current = await this.deps.store.get(row.id)
        if (current.state !== 'locking_evm') throw error
        this.deps.onTickError?.(current.id, error)
        await this.deps.store.fail(current.id, current.state, error.message)
        return false
      }
    })
  }

  /**
   * Every live row, one tick each.
   *
   * A failing row must not stop the others: this shares a loop with the other
   * corridors, and one stuck swap taking the sweep down would stall all of them.
   */
  tickAll(): Promise<EvmSendSwapRow[]> {
    if (this.sweepInFlight) return this.sweepInFlight
    this.sweepInFlight = this.sweepRows().finally(() => {
      this.sweepInFlight = undefined
    })
    return this.sweepInFlight
  }

  private async sweepRows(): Promise<EvmSendSwapRow[]> {
    const rows = await sweep(
      await this.deps.store.findLive(),
      { tick: (id) => this.tick(id), onTickError: (id, error) => this.deps.onTickError?.(id, error) },
      this.deps.store,
    )
    await this.watchLateLocks()
    return rows
  }

  async payoutFundingRecoverySweep(): Promise<void> {
    try {
      await this.deps.payoutFunding?.sweepRecovery()
    } catch (error) {
      this.deps.onTickError?.('payout-funding-recovery', error)
    }
  }

  /**
   * Keep reading the contract for a closed row whose ERC20 may still be out: a
   * lock still pending at the timeout refund can mine at ANY later height, by
   * when the row has left `findLive()` and nothing asks again (#162). REPORTS,
   * never re-drives; the preimage is kept because no later read recovers it.
   */
  private async watchLateLocks(): Promise<void> {
    const { store } = this.deps
    const watched = await store.findClosedOverLock(this.now())
    if (watched.length === 0) return
    const height = await this.deps.blockHeight()
    for (const row of watched) {
      try {
        const lock = this.deps.lockFor(row)
        const presentP = this.deps.evm.isLocked(lock)
        const claimedP =
          row.preimage === null
            ? this.claimScanFloor(row, height).then((floor) =>
                this.deps.evm.findClaimPreimage(lock, floor, {
                  minConfirmations: row.minConfirmations,
                  minAgeSeconds: row.minAgeSeconds,
                  nowSeconds: this.now(),
                }),
              )
            : Promise.resolve(null)
        const [presentR, claimedR] = await Promise.allSettled([presentP, claimedP])
        if (presentR.status === 'rejected') throw presentR.reason
        if (claimedR.status === 'rejected') throw claimedR.reason
        const present = presentR.value
        const claimed = claimedR.value
        if (claimed !== null) {
          await store.patch(row.id, { preimage: Buffer.from(claimed).toString('hex') })
          this.deps.onTickError?.(
            row.id,
            new Error(
              `the client claimed the ERC20 after this row was closed; its preimage is now on the row and the` +
                ` Arkade lockup is claimable until ${row.refundLocktime}`,
            ),
          )
        } else if (present && !this.lateLockReported.has(row.id)) {
          // Once per row: a line per sweep for hours buries the one that matters.
          this.lateLockReported.add(row.id)
          this.deps.onTickError?.(
            row.id,
            new Error(
              `the ERC20 lock is funded on a closed row; the solver may refund it from block ${row.evmTimeout}` +
                ` and the client may claim it with the preimage at any height`,
            ),
          )
        }
      } catch (error) {
        this.deps.onTickError?.(row.id, error)
      }
    }
  }

  /**
   * Push the covenant refund for every refused swap whose lockup is still at
   * the script.
   *
   * The same courtesy the Lightning corridor's refundSweep is: the refund can
   * only pay the client's committed address, so pushing it costs the provider
   * nothing and makes a refused client whole IMMEDIATELY rather than at the
   * timelocked refund leaves hours later. The non-interactive leaf has no
   * timelock — `refused` EVM rows are always RFQ-family, so the eight-leaf
   * script with that leaf is what the lockup was funded against.
   *
   * The empty-read discipline is the Lightning sweep's, for the same reason:
   * recording "external" on one empty read is a one-way door that would report
   * a client's sats as refunded while they still sit at the script.
   */
  async refundSweep(): Promise<string[]> {
    const { store, arkade } = this.deps
    const pushed: string[] = []
    for (const row of await store.findRefundable()) {
      try {
        const outputs = await arkade.findLockups(row.pkScript)
        if (outputs.length === 0) {
          if (!(await arkade.lockupProvablySpent(row.pkScript))) continue
          await store.patch(row.id, { refund_outcome: 'external' })
          continue
        }
        if (this.deps.claimCollateral && !(await this.deps.claimCollateral(row))) continue
        const txid = await arkade.refund(evmSendCovenantRowFor(row), outputs)
        await store.patch(row.id, refundRecord(outputs, txid, this.now()))
        pushed.push(row.id)
      } catch (error) {
        this.deps.onTickError?.(row.id, error)
      }
    }
    return pushed
  }

  /**
   * `refused` rows only, and no verdict hook: an exposed row here means an EVM
   * payout is out, which the chain answers rather than a Lightning rail.
   */
  async refundSweptLockup(pkScript: string): Promise<SweptLockupRefund> {
    const { store, arkade } = this.deps
    const ops = sweptOpsFrom(arkade, evmSendCovenantRowFor)
    if (!ops) return null
    return refundSweptLockupFor<EvmSendSwapRow>(pkScript, {
      ...ops,
      claimCollateral: this.deps.claimCollateral,
      find: (script) => store.findByPkScript(script),
      record: (row, fields) => store.patch(row.id, refundColumnsOnly(fields)),
    })
  }
}
