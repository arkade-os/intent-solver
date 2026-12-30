/**
 * The onchain-send orchestrator: quote/fund/broadcast/claim, driven the same
 * way `src/send/orchestrator.ts` drives the Lightning leg — the row is the
 * truth, every step commits intent before the irreversible side effect, and
 * `tick` is safe to call from any number of concurrent callers.
 *
 * The Arkade-side script is UNCHANGED from the Lightning leg:
 * `CovenantSwapScript` already takes a raw 20-byte preimage hash and a
 * refund pkScript, neither of which is Lightning-specific. The client still
 * funds the Arkade lockup and still gets refunded there if the solver never
 * claims — exactly like the Lightning leg. What's new is the OTHER side: the
 * solver funds an onchain HTLC instead of paying an invoice, and claims the
 * Arkade lockup once the CLIENT reveals the preimage by claiming the onchain
 * HTLC (not automatically, the way a Lightning payment reveals it).
 */

import { base64, hex } from '@scure/base'
import { Transaction } from '@arkade-os/sdk'
import type {
  AdmissionRequest,
  AdmissionStrategy,
  FloatRequirement,
} from '@arkade-os/solver-core/core/admissionStrategy.js'
import { RFQ_PAIR_ONCHAIN_SEND } from '../wire/onchainPayloads.js'
import {
  DEFAULT_ONCHAIN_LOCKUP_TIMEOUT,
  HTLC_REFUND_MTP_MARGIN,
  ONCHAIN_DUST_SATS,
  arkadeClaimDeadline,
  evaluateOnchainSendAcceptance,
  isValidBoardingDelay,
  onchainRefundConfirmDeadline,
  unifiedRefundArmsAt,
  type OnchainSendAcceptanceRefusal,
} from '@arkade-os/solver-core/core/onchainSend.js'
import type { Limits } from '@arkade-os/solver-core/core/limits.js'
import { FREE, type Fee } from '@arkade-os/solver-core/core/corridorPolicy.js'
import { fixedFeePricing, type PricingStrategy } from '@arkade-os/solver-core/core/pricing.js'
import { paymentHashFromPreimage } from '@arkade-os/solver-core/core/preimage.js'
import { RFQ_ONCHAIN_SEND_V2, RFQ_UNIFIED_HTLC_V1 } from '@arkade-os/solver-core/core/rfqContract.js'
import { arkadeAddressPkScript, clientFundedLockupScript } from '@arkade-os/solver-arkade/arkade/quoteLockup.js'
import { COLLATERAL_ALREADY_ASSIGNED, type ClaimCollateral } from '@arkade-os/solver-core/core/sendCollateral.js'
import { claimOutputs, satsOutputs, type FundedOutput } from '@arkade-os/solver-arkade/arkade/wallet.js'
import { quoteCosignerKey } from '@arkade-os/solver-arkade/arkade/cosignerKey.js'
import { unilateralExitRecourse } from '@arkade-os/solver-arkade/arkade/unilateralExit.js'
import { advanceUnrolledClaims, awaitLeftover, lockupLeftover, settleUnrolledClaims } from '../unrolledSpendStep.js'
import { MAX_LOCKUP_SPEND_INPUTS, refundRecord } from '@arkade-os/solver-arkade/arkade/wallet.js'
import { buildOnchainHtlc, ONCHAIN_NETWORKS } from '@arkade-os/solver-rails/onchain/htlc.js'
import { buildUnifiedOnchainHtlc } from './unifiedOnchainHtlc.js'
import {
  buildOnchainRefundTx,
  estimateRefundTxVsize,
  signOnchainRefundTx,
  type OnchainSigner,
} from '@arkade-os/solver-rails/onchain/refund.js'
import { refundSpendVsize } from '@arkade-os/solver-rails/onchain/sizing.js'
import { affordableFee, bumpDue, outcomeOfAny, urgencyFeeRate } from '@arkade-os/solver-rails/onchain/feeBump.js'
import type { OnchainSendBackend, OnchainSpend, ReceiveSettlement } from '@arkade-os/solver-core/ports/onchain.js'
import type { OnchainSendSwapRow, OnchainSendSwapStore } from '../db/onchainSwaps.js'
import type { SwapNetwork } from '@arkade-os/solver-core/core/networks.js'
import type { ArkadeOps, CovenantScriptRow } from './orchestrator.js'
import {
  refundColumnsOnly,
  refundSweptLockupFor,
  sweptOpsFrom,
  type SweptLockupRefund,
} from '@arkade-os/solver-arkade/arkade/sweptLockupRefund.js'
import { capture, unwrap } from '@arkade-os/solver-core/util/capture.js'
import { nowSeconds } from '@arkade-os/solver-core/util/poll.js'
import { unilateralLadderFor } from '@arkade-os/solver-core/core/send.js'
import { askApproval, type ApprovalCheck } from '@arkade-os/solver-core/core/approvalGate.js'
import { guardedTick, sweep } from '@arkade-os/solver-core/util/sweep.js'
import { wasRead } from '@arkade-os/solver-core/util/wasRead.js'
import { stepFor } from '@arkade-os/solver-core/core/stateMachine.js'
import { OnchainSendMachine } from '../machines/onchainSend.js'
import {
  lockupShortfall,
  onchainFundingRefusal,
  planOnchainSend,
  planRefundNotSent,
  type OnchainSendAction,
  type OnchainSendReads,
} from '@arkade-os/solver-core/core/onchainSendPlan.js'
import { adoptedOnly, providerKeyCurrent, unadopted } from '../legs/arkadeLockup.js'
import { recordingOnchainReads, type OnchainSendReadsSeen } from './onchainReadsSeen.js'
import { claimClientLockup } from '../legs/clientLockupClaim.js'
import { QUOTE_RATE_LIMIT, QUOTE_RATE_WINDOW_SECONDS, RateLimiter } from '@arkade-os/solver-core/core/rateLimit.js'
import { UniqueConstraintError } from '@arkade-os/solver-core/core/driver.js'

export type { ArkadeOps as OnchainArkadeOps } from './orchestrator.js'

export interface OnchainSendServiceDeps {
  claimCollateral?: ClaimCollateral
  quoteLimiter?: RateLimiter
  /**
   * How this corridor prices. Absent means the configured flat+bps `fee`,
   * which is what every deployment used before pricing became injectable.
   */
  pricing?: PricingStrategy
  store: OnchainSendSwapStore
  onchain: OnchainSendBackend
  arkade: ArkadeOps
  limits: Limits
  network: SwapNetwork
  maxExposedSats: number
  /** Sum of committed sats across every corridor, not just this notebook. */
  totalCommitted: () => Promise<number>
  /**
   * Reserves cap headroom for a quote that has not yet inserted its row.
   * SHARE one instance across every corridor — a per-corridor control bounds
   * only its own concurrency, which is the narrower half of the problem.
   */
  admission: AdmissionStrategy
  /** The wallet this corridor pays from. Absent leaves admission at the cap alone. */
  float?: {
    read(): { sats: number; ageMs: number } | null
    fundingFeeSats(): number
  }
  /** Sampled sat/vB — never an upstream call per quote. Null or absent falls back to {@link MIN_RELAY_FEE_RATE}. */
  feeRate?: () => number | null
  /** Signs the solver's own onchain refund spend — matches `ArkadeContext.identity`'s shape exactly. */
  signer: OnchainSigner
  cosignOnchainTx?: (psbtBase64: string) => Promise<string>
  /** Where the solver's own refunded onchain sats go. A P2TR pkScript the solver controls. */
  refundDestinationScript: Uint8Array
  /**
   * What this corridor charges. The client locks the full amount; the solver
   * funds the onchain HTLC with the amount MINUS the fee, persisted on the
   * row as `payoutSats` at quote time. Omitted means free, which is what it
   * charged before fees existed.
   */
  fee?: Fee
  /**
   * The OTHER corridors' stores, consulted for the duplicate-hash check. A
   * hash live in ANY corridor's store is spoken for — see the send
   * orchestrator's own `peerStores` for the self-payment blind spot this
   * closes.
   */
  peerStores?: readonly { findLiveByPaymentHash(paymentHash: string): Promise<unknown> }[]
  /** The large-swap approval gate. Absent means no gate. @see core/approvalGate.ts */
  approvalGate?: ApprovalCheck
  /**
   * Told what the planner chose for a row, and what it read to choose it, before that step is carried out.
   * For comparing another model against this one. It cannot change the step, and the tick stops waiting for it
   * after `ON_PLANNED_DEADLINE_MS`.
   */
  onPlanned?: (row: OnchainSendSwapRow, next: OnchainSendAction, seen: OnchainSendReadsSeen) => Promise<void>
  now?: () => number
}

const ON_PLANNED_DEADLINE_MS = 2_000

export type QuoteRefusal =
  | OnchainSendAcceptanceRefusal
  | 'rate_limited'
  | 'fee_consumes_swap'
  | 'payout_below_dust'
  | 'duplicate_swap'
  | 'provider_at_capacity'
  | 'insufficient_float'
  | 'invalid_refund_address'
  | 'unsupported_emulator_pubkey'

export type QuoteOutcome =
  { accepted: true; swap: OnchainSendSwapRow; lockupDeadline: number } | { accepted: false; reason: QuoteRefusal }

export interface OnchainQuoteRequest {
  requesterKey?: string
  /** `sha256(P)`, hex (64 chars) — client-chosen; the client is the eventual onchain claimer. Same wire field as `payment_hash`. */
  paymentHash: string
  /**
   * The amount the request carries, read through `amountSide`: the client's
   * give (what they lock at the Arkade covenant) for exact-in, the payout
   * (what lands in the onchain HTLC) for exact-out.
   */
  amountSats: number
  /** exact-in (default): the fee comes out of the payout. exact-out: the give is solved up from the corridor's fee. */
  amountSide?: 'from' | 'to'
  /** The client's x-only pubkey for the onchain HTLC's claim leaf. Wire field `payout_pubkey`. */
  payoutPubkey: string
  /** The client's Arkade refund address — same role as the Lightning leg's `refund_address`. */
  refundAddress: string
  /**
   * The client's own refund key for the covenant's client-side leaves.
   * Required — unlike the Lightning leg, this corridor has no legacy family
   * to accommodate an absent one; every quote gets the extended, eight-leaf
   * script.
   */
  clientRefundPubkey: string
  /** The co-signer key the client derived with, x-only. Absent: the default. */
  emulatorPubkey?: string
  contractVersion?: string
  /** The client's half of the `unified-htlc-v1` Bitcoin lockup terms. */
  unifiedHtlc?: { payoutPkScript: string; maxNetworkFeeSats: number }
  rfqId?: string
}

/** Extract the preimage from a claim witness: `[signature, preimage, claimScript, controlBlock]`. */
// A unified claim's layout varies by leaf, so its preimage is found by hash rather than by position.
const preimageFromClaimWitness = (witness: Uint8Array[], row: OnchainSendSwapRow): Uint8Array | null =>
  row.unifiedHtlc
    ? (witness.find((item) => item.length === 32 && paymentHashFromPreimage(item) === row.paymentHash) ?? null)
    : (witness[1] ?? null)

/** `paySender` holds every covenant refund to paying the solver's pinned script the HTLC's full value. */
const paysCovenantRefund = (row: OnchainSendSwapRow, spend: OnchainSpend): boolean =>
  spend.outputs.some(
    (output) => hex.encode(output.pkScript) === row.unifiedHtlc?.refundPkScript && output.valueSats >= row.payoutSats,
  )

/** A covenant refund leaf in the witness that paid nothing on L1: § 7.1.1.2's batch registration path. */
const revealsCovenantRefund = (network: SwapNetwork, row: OnchainSendSwapRow, spend: OnchainSpend): boolean => {
  if (!row.unifiedHtlc) return false
  const leaves = buildUnifiedOnchainHtlcFor(network, {
    ...row,
    unifiedHtlc: row.unifiedHtlc,
  }).covenantRefundScripts.map((leaf) => hex.encode(leaf))
  const leafScript = spend.witness.at(-2)
  return leafScript !== undefined && leaves.includes(hex.encode(leafScript))
}

/** The one output of a recorded funding that pays this swap's HTLC exactly. */
const fundingOutputOf = (tx: string, row: OnchainSendSwapRow): { txid: string; vout: number } => {
  const parsed = Transaction.fromRaw(hex.decode(tx), { allowUnknownInputs: true, allowUnknownOutputs: true })
  const vouts: number[] = []
  for (let i = 0; i < parsed.outputsLength; i++) {
    const { script, amount } = parsed.getOutput(i)
    if (script && hex.encode(script) === row.onchainPkScript && amount === BigInt(row.payoutSats)) vouts.push(i)
  }
  if (vouts.length !== 1) throw new Error(`recorded funding ${parsed.id} pays this HTLC ${vouts.length} times`)
  return { txid: parsed.id, vout: vouts[0]! }
}

/** Every version of our refund that could still confirm, newest first: a replacement does not revoke what it replaced. */
const trackedRefundTxids = (row: OnchainSendSwapRow): string[] =>
  row.onchainRefundTxid === null ? row.onchainRefundPriorTxids : [row.onchainRefundTxid, ...row.onchainRefundPriorTxids]

/** How long the refund sweep trusts an `unknown` verdict before asking the indexer again. */
export const UNKNOWN_LOCKUP_RECHECK_SECONDS = 3600

class UnknownLockupError extends Error {}

/**
 * Why {@link OnchainSendSwapService.pushRefund} could not act on an empty
 * lockup. Wording only — neither branch records an outcome. The `unspent` bound
 * runs from `refundLocktime`, the only clock that starts when the retries do.
 */
const unrefundableReason = (evidence: 'unknown' | 'unspent', row: OnchainSendSwapRow, now: number): string => {
  if (evidence === 'unknown') {
    return 'the unfiltered view reports no output at this lockup script, so no spend is provable and nothing is there to give back — an unfunded quote stays this way and is rechecked hourly; a funded one needs a human'
  }
  const stale = now - row.refundLocktime
  return stale > DEFAULT_ONCHAIN_LOCKUP_TIMEOUT
    ? `the spendable view is empty; the unfiltered view still reports an unspent output, ${stale}s past the refund locktime — too long to be one view catching up, and it needs a human`
    : 'the spendable view is empty; the unfiltered view still reports an unspent output — the spendable view is behind, so this retries'
}

/**
 * One attempt at the solver's own onchain HTLC refund — see
 * {@link OnchainSendSwapService.pushOnchainHtlcRefund}.
 *
 * The two PERMANENT refusals come back as data rather than as a throw because
 * the callers record them differently: the automatic path burns the row to
 * `stuck`, the operator override prints the reason and leaves the row alone.
 * A TRANSIENT fault (the fee estimate or the broadcast RPC failing) still
 * throws, so neither caller can mistake "the node was unreachable" for "this
 * refund is impossible" — the distinction that keeps a network blip from
 * permanently sticking a row that only needed the next sweep.
 */
type OnchainHtlcRefundAttempt =
  | { broadcast: true; txid: string }
  /** `retry`: a fee this payout cannot carry is a verdict about one moment's mempool; a bad rebuild is not. */
  | { broadcast: false; reason: string; retry: boolean }

const MIN_RELAY_FEE_RATE = 1

/**
 * Re-exported, not defined here: `core/onchainSend.ts` owns it now, because
 * `onchainRefundLocktimeFor` has to reserve time to answer a claim that lands
 * inside this margin. Kept exported from here so the callers that already
 * import it — and the tests that pin refund arming against it — do not move.
 */
export { HTLC_REFUND_MTP_MARGIN }

type HtlcTermsRow = Pick<
  OnchainSendSwapRow,
  'paymentHash' | 'payoutPubkey' | 'htlcPubkey' | 'htlcLocktime' | 'serverPubkey' | 'payoutSats' | 'unifiedHtlc'
>

const htlcTermsOf = (network: SwapNetwork, row: HtlcTermsRow) => ({
  network: ONCHAIN_NETWORKS[network],
  paymentHash: row.paymentHash,
  claimPubkey: hex.decode(row.payoutPubkey),
  refundPubkey: hex.decode(row.htlcPubkey),
  refundLocktime: row.htlcLocktime,
})

const buildUnifiedOnchainHtlcFor = (
  network: SwapNetwork,
  row: HtlcTermsRow & { unifiedHtlc: NonNullable<OnchainSendSwapRow['unifiedHtlc']> },
) =>
  buildUnifiedOnchainHtlc({
    ...htlcTermsOf(network, row),
    operatorPubkey: hex.decode(row.serverPubkey).subarray(-32),
    refundDelay: row.unifiedHtlc.refundDelay,
    claimDelay: row.unifiedHtlc.claimDelay,
    payoutPkScript: hex.decode(row.unifiedHtlc.payoutPkScript),
    refundPkScript: hex.decode(row.unifiedHtlc.refundPkScript),
    amountSats: row.payoutSats,
    maxNetworkFeeSats: row.unifiedHtlc.maxNetworkFeeSats,
  })

const onchainHtlcFor = (network: SwapNetwork, row: HtlcTermsRow) =>
  row.unifiedHtlc
    ? buildUnifiedOnchainHtlcFor(network, { ...row, unifiedHtlc: row.unifiedHtlc })
    : buildOnchainHtlc(htlcTermsOf(network, row))

/**
 * Maps the onchain row's fields onto the shape `covenantScriptFromRow` needs — see `CovenantScriptRow`'s doc comment.
 *
 * Exported for the watch loop's VTXO-lifecycle pass, which has to rebuild the
 * same lockup script this orchestrator does in order to register it as a
 * contract. Sharing the one mapping is the point: a second copy in the caller
 * would derive a different script the moment either drifted, and a contract
 * row is keyed by exactly that script.
 */
export const covenantRowFor = (row: OnchainSendSwapRow): CovenantScriptRow => ({
  id: row.id,
  receiverPubkey: row.providerPubkey,
  serverPubkey: row.serverPubkey,
  paymentHash: row.paymentHash,
  refundLocktime: row.refundLocktime,
  claimDelay: row.claimDelay,
  emulatorPubkey: row.emulatorPubkey,
  // Selects the lockup's template: the same tree as a unified Lightning send.
  contractVersion: row.unifiedHtlc ? RFQ_UNIFIED_HTLC_V1 : undefined,
  amountSats: row.amountSats,
  refundPkScript: row.refundPkScript,
  pkScript: row.pkScript,
  clientRefundPubkey: row.clientRefundPubkey,
  refundWithoutReceiverDelay: row.refundWithoutReceiverDelay,
  refundDelay: row.refundDelay,
  receiverPkScript: row.receiverPkScript,
  nonInteractiveParameters: row.nonInteractiveParameters,
})

type FailAction = Extract<OnchainSendAction, { do: 'fail' }>

/** The planner's reads for one tick, and the lockup outputs it read, which adopting them needs in full. */
interface TickReads extends OnchainSendReads {
  lockupOutputs: FundedOutput[] | null
  /** Every output at the lockup address, once a read fetched them. Only `onPlanned` is handed these. */
  available?: FundedOutput[]
}

export class OnchainSendSwapService {
  private readonly now: () => number
  private readonly quoteLimiter: RateLimiter
  private readonly inFlight = new Set<string>()
  private readonly fee: Fee
  /** How this corridor prices. Defaults to the configured flat+bps fee. */
  private readonly pricing: PricingStrategy

  private readonly admission: AdmissionStrategy
  private refundVsize?: number
  private readonly unknownLockups = new Map<string, { error: Error; until: number }>()

  constructor(private readonly deps: OnchainSendServiceDeps) {
    this.now = deps.now ?? nowSeconds
    this.quoteLimiter = deps.quoteLimiter ?? new RateLimiter(QUOTE_RATE_LIMIT, QUOTE_RATE_WINDOW_SECONDS, this.now)
    this.fee = deps.fee ?? FREE
    this.pricing = deps.pricing ?? fixedFeePricing(this.fee)
    this.admission = deps.admission
  }

  onTickError?: (id: string, error: unknown) => void

  /**
   * Its twin: this swap ticked cleanly, so what it was failing at is over.
   * Fired only from the sweep, and only for a row that actually ran.
   */
  onTickSuccess?: (id: string) => void

  /**
   * Set by the host: is this swap being held off after repeated failures?
   *
   * Safe to skip by this class own contract — a tick is re-entrant and re-reads
   * the row — so a skipped tick costs latency on a swap that was failing anyway,
   * and spares the backend a question whose answer has not changed.
   * @see packages/solver-app/src/ops/tickErrors.ts
   */
  shouldSkipTick?: (id: string) => boolean

  async quote(request: OnchainQuoteRequest): Promise<QuoteOutcome> {
    const unifiedHtlc = request.contractVersion === RFQ_UNIFIED_HTLC_V1 ? request.unifiedHtlc : undefined
    const unifiedLockup = unifiedHtlc !== undefined
    // `paySender` pins a v1 program, so a wallet whose refund address is not Taproot cannot serve it.
    const solverRefundPkScript = hex.encode(this.deps.refundDestinationScript)
    if (
      request.contractVersion === RFQ_UNIFIED_HTLC_V1 &&
      (!unifiedHtlc || !/^5120[0-9a-f]{64}$/.test(solverRefundPkScript))
    ) {
      return { accepted: false, reason: 'contract_version_unsupported' }
    }
    if (!unifiedLockup && request.contractVersion !== undefined && request.contractVersion !== RFQ_ONCHAIN_SEND_V2) {
      return { accepted: false, reason: 'contract_version_unsupported' }
    }
    const { store, arkade, limits, network } = this.deps

    // Only a refund to THIS server is recoverable without another deployment's cooperation.
    const refundPkScript = arkadeAddressPkScript(request.refundAddress, arkade.hrp, arkade.serverPubkey)
    if (refundPkScript === null) return { accepted: false, reason: 'invalid_refund_address' }

    // exact-in: the client names what it GIVES. exact-out: it names what it
    // RECEIVES, and the give is solved up from the corridor's fee — the
    // payout is then the request by construction (`giveSatsFor`), which is
    // why `fee_consumes_swap` cannot fire on this side. The acceptance
    // bounds and the exposure cap both deal in the GIVE.
    const giveSats =
      request.amountSide === 'to'
        ? this.pricing.giveFor({ pair: RFQ_PAIR_ONCHAIN_SEND, payoutSats: request.amountSats })
        : request.amountSats
    const acceptance = evaluateOnchainSendAcceptance({
      amountSats: giveSats,
      limits,
      unilateralClaimDelay: arkade.delays.unilateralClaimDelay,
      boardingExitDelay: arkade.boardingExitDelay,
      now: this.now(),
      unifiedHtlc: unifiedHtlc !== undefined,
    })
    if (!acceptance.accept) return { accepted: false, reason: acceptance.reason }

    // The client locks the full give; the solver funds the onchain HTLC with
    // the give MINUS this corridor's fee. `payoutSatsFor` deliberately does
    // not clamp (see corridorPolicy.ts): a payout at or below zero is "the
    // fee ate the swap", refused by its own name rather than folded into
    // `amount_out_of_range` — the amount was inside the range, it just
    // cannot be priced. A payout below the dust floor would fund an HTLC
    // nobody can spend — the onchain legs' own floor, refused on BOTH sides:
    // a sub-dust payout is unfundable however the request named it.
    const payoutSats =
      request.amountSide === 'to'
        ? request.amountSats
        : this.pricing.payoutFor({ pair: RFQ_PAIR_ONCHAIN_SEND, giveSats })
    if (request.amountSide !== 'to' && payoutSats <= 0) {
      return { accepted: false, reason: 'fee_consumes_swap' }
    }
    if (payoutSats < this.refundablePayoutFloor()) {
      return { accepted: false, reason: 'payout_below_dust' }
    }
    const unifiedTerms =
      unifiedHtlc && acceptance.htlcRefundDelay !== undefined && acceptance.htlcClaimDelay !== undefined
        ? {
            ...unifiedHtlc,
            refundPkScript: solverRefundPkScript,
            refundDelay: acceptance.htlcRefundDelay,
            claimDelay: acceptance.htlcClaimDelay,
          }
        : null
    if (
      unifiedTerms &&
      (unifiedTerms.maxNetworkFeeSats <= 0 || payoutSats - unifiedTerms.maxNetworkFeeSats < ONCHAIN_DUST_SATS)
    ) {
      return { accepted: false, reason: 'payout_below_dust' }
    }

    const spokenFor = await Promise.all([
      store.findLiveByPaymentHash(request.paymentHash),
      ...(this.deps.peerStores ?? []).map((peer) => peer.findLiveByPaymentHash(request.paymentHash)),
    ])
    if (spokenFor.some(Boolean)) return { accepted: false, reason: 'duplicate_swap' }
    if (request.requesterKey !== undefined && !this.quoteLimiter.take(request.requesterKey)) {
      return { accepted: false, reason: 'rate_limited' }
    }
    if (unifiedLockup && request.emulatorPubkey !== undefined) {
      return { accepted: false, reason: 'unsupported_emulator_pubkey' }
    }
    const emulatorPubkey = unifiedLockup ? null : await quoteCosignerKey(arkade, request.emulatorPubkey)
    if (!unifiedLockup && emulatorPubkey === null) return { accepted: false, reason: 'unsupported_emulator_pubkey' }
    // RESERVED, not merely observed: the row below is what makes this swap
    // visible to `totalCommitted()`, and until it lands a concurrent quote
    // would read the same headroom and take it too. Held until the
    // insert succeeds, and handed back on every path that does not insert.
    const refusal: { ceiling?: 'exposure' | 'float' } = {}
    const reservation = await this.admission.admit({
      ...this.admissionRequest(giveSats, payoutSats),
      onRefused: (ceiling) => {
        refusal.ceiling = ceiling
      },
    })
    if (reservation === null) {
      return { accepted: false, reason: refusal.ceiling === 'float' ? 'insufficient_float' : 'provider_at_capacity' }
    }
    try {
      // The client's solo refund leaf has no CLTV: opening before our last claim, they could unroll, refund, then claim the HTLC.
      const ladder = unilateralLadderFor(
        arkade.delays,
        unifiedLockup ? acceptance.refundLocktime : arkadeClaimDeadline(acceptance.htlcLocktime),
        this.now(),
      )
      const serverKey = hex.decode(arkade.serverPubkey)
      const arkadeScript = clientFundedLockupScript(
        { ...arkade, emulatorPubkey },
        {
          paymentHash: request.paymentHash,
          refundLocktime: acceptance.refundLocktime,
          delays: ladder,
          clientRefundPubkey: request.clientRefundPubkey,
          refundPkScript,
        },
        unifiedLockup ? giveSats : undefined,
      )

      // acceptance.htlcLocktime is ALREADY an absolute unix-seconds CLTV
      // (src/core/onchainSend.ts's htlcLocktimeFor) — no block-height/chain-tip
      // conversion needed anywhere in this flow. buildOnchainHtlc takes the
      // wire-form sha256 paymentHash directly and derives the script's HASH160
      // commitment internally, same as arkadeScript above does via the shared
      // scriptHashFromPaymentHash helper.
      //
      // htlcPubkey: reusing the solver's Arkade settlement key as its onchain
      // HTLC key too. Cryptographically fine (both are secp256k1 x-only keys
      // in unrelated script contexts), but a deliberate v1 simplification, not
      // a requirement — a deployment that wants key separation between the two
      // roles can swap this for a dedicated onchain key without protocol impact.
      const htlcPubkey = arkade.providerPubkey
      const onchainHtlc = onchainHtlcFor(network, {
        paymentHash: request.paymentHash,
        payoutPubkey: request.payoutPubkey,
        htlcPubkey,
        htlcLocktime: acceptance.htlcLocktime,
        serverPubkey: arkade.serverPubkey,
        payoutSats,
        unifiedHtlc: unifiedTerms,
      })

      try {
        const swap = await store.insertQuote({
          id: crypto.randomUUID(),
          paymentHash: request.paymentHash,
          amountSats: giveSats,
          // Persisted, not recomputed later: once the client has locked, the fee
          // that priced their payout is a fact, whatever the config has changed
          // to since.
          payoutSats,
          refundLocktime: acceptance.refundLocktime,
          providerPubkey: arkade.providerPubkey,
          serverPubkey: arkade.serverPubkey,
          claimDelay: ladder.unilateralClaimDelay,
          refundDelay: ladder.unilateralRefundDelay,
          refundWithoutReceiverDelay: ladder.unilateralRefundWithoutReceiverDelay,
          pkScript: hex.encode(arkadeScript.pkScript),
          lockupAddress: arkadeScript.address(arkade.hrp, serverKey).encode(),
          refundPkScript: hex.encode(refundPkScript),
          emulatorPubkey,
          contractVersion: unifiedLockup ? request.contractVersion : undefined,
          unifiedHtlc: unifiedTerms,
          clientRefundPubkey: request.clientRefundPubkey,
          receiverPkScript: arkade.receiverPkScript,
          nonInteractiveParameters: !unifiedLockup,
          payoutPubkey: request.payoutPubkey,
          htlcPubkey,
          htlcLocktime: acceptance.htlcLocktime,
          minConfirmations: acceptance.minConfirmations,
          onchainAddress: onchainHtlc.address,
          onchainPkScript: hex.encode(onchainHtlc.pkScript),
          rfqId: request.rfqId,
        })
        return { accepted: true, swap, lockupDeadline: acceptance.lockupDeadline }
      } catch (error) {
        if (error instanceof UniqueConstraintError) {
          return { accepted: false, reason: 'duplicate_swap' }
        }
        throw error
      }
    } finally {
      // Success or failure, the claim is done: on success the row now
      // counts in `totalCommitted()`, and leaving it up would count the
      // same sats twice; on failure nothing was committed at all.
      reservation.release()
    }
  }

  // Payout PLUS the broadcast fee: the payout alone would admit a swap that
  // then fails inside `fund()`, the same defect one layer up.
  private floatRequirement(payoutSats: number): FloatRequirement | undefined {
    const float = this.deps.float
    if (!float) return undefined
    return {
      requiredSats: payoutSats + float.fundingFeeSats(),
      available: float.read(),
      owedSats: () => this.deps.store.owedPayoutSats(),
    }
  }

  private admissionRequest(giveSats: number, payoutSats: number): AdmissionRequest {
    return {
      pair: RFQ_PAIR_ONCHAIN_SEND,
      giveSats,
      capSats: this.deps.maxExposedSats,
      committedSats: this.deps.totalCommitted,
      float: this.floatRequirement(payoutSats),
    }
  }

  // Dust PLUS the refund's own fee: under it an unclaimed HTLC cannot be returned, and its claim leaf never expires.
  private refundablePayoutFloor(): number {
    this.refundVsize ??= refundSpendVsize({
      network: ONCHAIN_NETWORKS[this.deps.network],
      destinationScript: this.deps.refundDestinationScript,
    })
    const rate = Math.max(this.deps.feeRate?.() ?? 0, MIN_RELAY_FEE_RATE)
    return ONCHAIN_DUST_SATS + Math.ceil(this.refundVsize * rate)
  }

  /**
   * The smallest payout this corridor would fund — the floor under a float that
   * can serve at all. Answered here because a second derivation in a caller
   * would drift from what admission actually accepts.
   */
  minimumPayoutSats(): number {
    return Math.max(
      this.refundablePayoutFloor(),
      this.pricing.payoutFor({ pair: RFQ_PAIR_ONCHAIN_SEND, giveSats: this.deps.limits.minSats }),
    )
  }

  /** An open-RFQ bid, priced at the strategy's ceiling so the {@link quote} that follows can only meet or beat it. */
  previewAmounts(amount: number, side: 'from' | 'to'): { fromAmount: number; toAmount: number } | undefined {
    if (!Number.isSafeInteger(amount) || amount <= 0) return undefined
    const pricing = this.pricing.ceiling ?? this.pricing
    const fromAmount = side === 'from' ? amount : pricing.giveFor({ pair: RFQ_PAIR_ONCHAIN_SEND, payoutSats: amount })
    const toAmount = side === 'to' ? amount : pricing.payoutFor({ pair: RFQ_PAIR_ONCHAIN_SEND, giveSats: fromAmount })
    // An exact-out close re-prices the give at the live fee, so the minimum binds that smaller give.
    const closeGive =
      side === 'to' ? this.pricing.giveFor({ pair: RFQ_PAIR_ONCHAIN_SEND, payoutSats: amount }) : fromAmount
    if (
      !Number.isSafeInteger(fromAmount) ||
      !Number.isSafeInteger(toAmount) ||
      closeGive < this.deps.limits.minSats ||
      fromAmount > this.deps.limits.maxSats ||
      toAmount < this.refundablePayoutFloor()
    )
      return undefined
    return { fromAmount, toAmount }
  }

  async canBid(fromAmount: number, toAmount: number, side: 'from' | 'to'): Promise<boolean> {
    if (!this.admission.canAdmit) return false
    const giveSats =
      side === 'to' ? this.pricing.giveFor({ pair: RFQ_PAIR_ONCHAIN_SEND, payoutSats: toAmount }) : fromAmount
    const payoutSats = side === 'from' ? this.pricing.payoutFor({ pair: RFQ_PAIR_ONCHAIN_SEND, giveSats }) : toAmount
    const { minSats, maxSats } = this.deps.limits
    if (
      !Number.isSafeInteger(giveSats) ||
      giveSats < minSats ||
      giveSats > maxSats ||
      !Number.isSafeInteger(payoutSats) ||
      payoutSats < this.refundablePayoutFloor()
    )
      return false
    return this.admission.canAdmit(this.admissionRequest(giveSats, payoutSats))
  }

  tick(id: string): Promise<OnchainSendSwapRow> {
    return guardedTick(id, this.inFlight, this.deps.store, (row) => this.step(row))
  }

  async tickAll(): Promise<OnchainSendSwapRow[]> {
    return sweep(await this.deps.store.findRecoverable(), this, this.deps.store, { inFlight: this.inFlight })
  }

  /**
   * Push the covenant refund for ONE row's Arkade lockup, back to the client's
   * committed refund destination.
   *
   * The single definition of "refund this row", shared by the automatic sweep
   * and the operator's {@link refundNow} below so the two can never drift on
   * what that means. Throws on failure rather than swallowing: the sweep wants
   * to log and move to the next row, an operator wants the reason on stdout.
   *
   * @returns the Arkade txid, or null when the script is PROVABLY empty — the
   * client (or another watcher) already moved it. The outcome discriminator
   * records that; the txid column only ever holds txids.
   */
  private async pushRefund(row: OnchainSendSwapRow, options: { sweptToo?: boolean } = {}): Promise<string | null> {
    const { store, arkade } = this.deps
    const outputs = await arkade.findLockups(row.pkScript)
    if (outputs.length === 0) {
      // Only a batch reaches a swept lockup. Unattended, the float pass finds
      // one through the recovery guard; here only {@link refundNow} opts in.
      if (options.sweptToo) {
        const swept = (await arkade.findSweptLockups?.(row.pkScript)) ?? []
        if (swept.length > 0 && arkade.refundSwept) {
          if (this.deps.claimCollateral && !(await this.deps.claimCollateral(row))) {
            throw new Error(COLLATERAL_ALREADY_ASSIGNED)
          }
          const txid = await arkade.refundSwept(covenantRowFor(row), swept)
          await store.patch(row.id, { refund_outcome: 'pushed', refund_ark_txid: txid })
          return txid
        }
      }
      // The Lightning leg's `pushRefund` guards this identically, for the
      // identical reason: `findLockups` is `spendableOnly`, so an empty answer
      // is not proof of a spend, and `findRefundable` (src/db/onchainSwaps.ts)
      // filters `refund_outcome IS NULL` — so recording one shuts the row for
      // good and reports the swap refunded while the money is still there.
      //
      // Throwing rather than returning null is this method's EXISTING contract
      // for "I could not do it", and it is what makes one guard correct for
      // both callers: `refundSweep` logs it through `onTickError` and retries
      // the row next pass, while an operator running {@link refundNow} is told
      // why, instead of being handed a `null` that reads as "already refunded"
      // — the very mistake this guard exists to stop making to a client.
      const evidence = await arkade.lockupSpendEvidence(row.pkScript)
      if (evidence !== 'spent') {
        const message = `swap ${row.id}: ${unrefundableReason(evidence, row, this.now())}`
        throw evidence === 'unknown' ? new UnknownLockupError(message) : new Error(message)
      }
      if (this.deps.claimCollateral && !(await this.deps.claimCollateral(row))) {
        throw new Error(COLLATERAL_ALREADY_ASSIGNED)
      }
      await store.patch(row.id, { refund_outcome: 'external' })
      return null
    }
    if (this.deps.claimCollateral && !(await this.deps.claimCollateral(row))) {
      throw new Error(COLLATERAL_ALREADY_ASSIGNED)
    }
    const txid = await arkade.refund(covenantRowFor(row), outputs)
    await store.patch(row.id, refundRecord(outputs, txid, this.now()))
    return txid
  }

  /** Unspent: our refund was reorged out. A matching preimage: their claim replaced it, so claim, don't release. */
  private async onchainRefundIsFinal(row: OnchainSendSwapRow): Promise<boolean> {
    const { onchain } = this.deps
    if (!row.fundingTxid || row.fundingVout === null) return false
    const witness = await onchain.findSpendWitness({
      txid: row.fundingTxid,
      vout: row.fundingVout,
      outputScript: hex.decode(row.onchainPkScript),
    })
    if (!witness) return false
    const preimage = preimageFromClaimWitness(witness, row)
    if (preimage && paymentHashFromPreimage(preimage) === row.paymentHash) {
      throw new Error(
        `swap ${row.id}: the onchain HTLC this row refunded now reads as claimed, preimage ${hex.encode(preimage)} — ` +
          'claim the arkade lockup with it instead of releasing it to the client',
      )
    }
    return true
  }

  async refundSweep(): Promise<string[]> {
    const pushed: string[] = []
    const now = this.now()
    const [refundableRows, releasableRows] = await Promise.all([
      this.deps.store.findRefundable(now),
      this.deps.store.findReleasable(now),
    ])
    const rows = [...refundableRows, ...releasableRows]
    const refundable = new Set(rows.map((row) => row.id))
    for (const id of this.unknownLockups.keys()) if (!refundable.has(id)) this.unknownLockups.delete(id)
    for (const row of rows) {
      // An unfunded quote reads `unknown` for good; a late funding is still caught within one recheck.
      const parked = this.unknownLockups.get(row.id)
      if (parked && parked.until > this.now()) {
        this.onTickError?.(row.id, parked.error)
        continue
      }
      this.unknownLockups.delete(row.id)
      try {
        if (row.state === 'refunded' && !(await this.onchainRefundIsFinal(row))) continue
        if (await this.pushRefund(row)) pushed.push(row.id)
      } catch (error) {
        if (error instanceof UnknownLockupError) {
          this.unknownLockups.set(row.id, { error, until: this.now() + UNKNOWN_LOCKUP_RECHECK_SECONDS })
        }
        this.onTickError?.(row.id, error)
      }
    }
    return pushed
  }

  /** `refused` rows only, and no verdict hook: an exposed row here means the solver's own L1 HTLC is out, which {@link reclaimOnchainHtlc} answers. */
  async refundSweptLockup(pkScript: string): Promise<SweptLockupRefund> {
    const { store, arkade } = this.deps
    const ops = sweptOpsFrom(arkade, covenantRowFor)
    if (!ops) return null
    return refundSweptLockupFor<OnchainSendSwapRow>(pkScript, {
      ...ops,
      claimCollateral: this.deps.claimCollateral,
      find: (script) => store.findByPkScript(script),
      // No `lockup_value`: this store's only such column is the SOLVER's L1
      // HTLC value, which a client-side refund says nothing about.
      record: (row, fields) => store.patch(row.id, refundColumnsOnly(fields)),
    })
  }

  /**
   * Operator override: push the covenant refund for ONE specific row now,
   * whatever state it is in — the only way a `stuck` swap's Arkade lockup ever
   * moves again.
   *
   * ARKADE LOCKUP ONLY. This never touches the solver's own onchain HTLC, even
   * though it lives on the onchain corridor's service — "onchain" here names
   * the corridor the row belongs to, not the leg being refunded. The other
   * leg is {@link reclaimOnchainHtlc}.
   *
   * `findRefundable` selects `refused` rows only, so the automatic sweep never touches
   * a swap that was ever EXPOSED — and here `stuck` conflates outcomes that are
   * opposites. `whenClaiming` reaches it holding a preimage the client already
   * revealed, so the solver has PAID OUT and refunding would pay the client twice;
   * `whenRefundingOnchain`'s dust case reaches it with that output UNSPENT, which the claim
   * leaf's missing locktime makes "not yet" rather than "never" — so reclaim that leg first
   * ({@link reclaimOnchainHtlc}) or refunding hands over BOTH. Nothing on the row separates the two —
   * `failure_reason` is free text, and even the "spent by something other than a
   * matching claim" verdict is a guess, since `preimageFromClaimWitness` reads
   * `witness[1]`. A human reads the chain; this is how they act on it.
   *
   * No deadline wait: the leaf this spends is the covenant's
   * `nonInteractiveRefund` (server + receiver + emulator), which carries no
   * timelock, so once that decision is made there is nothing left to wait for.
   */
  async refundNow(id: string): Promise<string | null> {
    const row = await this.deps.store.get(id)
    // A claim already on the row is not undone by a spend read that has fallen behind.
    const found = row.preimage === null ? await this.clientClaimPreimage(row) : null
    const preimage = row.preimage ?? (found && hex.encode(found))
    if (preimage) {
      throw new Error(
        `swap ${id}: the client already claimed the onchain HTLC, preimage ${preimage} — ` +
          'refunding the arkade lockup would pay them twice; claim the lockup with that preimage instead',
      )
    }
    return this.pushRefund(row, { sweptToo: true })
  }

  /** The client's revealed preimage if they already claimed the onchain HTLC, else null. */
  private async clientClaimPreimage(row: OnchainSendSwapRow): Promise<Uint8Array | null> {
    const { onchain } = this.deps
    if (!row.fundingTxid || row.fundingVout === null) return null
    const witness = await onchain.findSpendWitness({
      txid: row.fundingTxid,
      vout: row.fundingVout,
      outputScript: hex.decode(row.onchainPkScript),
    })
    const preimage = witness ? preimageFromClaimWitness(witness, row) : null
    return preimage && paymentHashFromPreimage(preimage) === row.paymentHash ? preimage : null
  }

  /**
   * Operator override for the OTHER leg: rebuild and broadcast the solver's
   * own onchain HTLC refund for one row now, whatever state it is in.
   *
   * {@link refundNow} moves the CLIENT's Arkade lockup back; this reclaims the
   * SOLVER's own L1 sats. Without it those sats have no recourse once
   * `whenRefundingOnchain` fails: `fail()` routes every EXPOSED state to `stuck`, which
   * is not a key of `LEGAL_EDGES` and has no case in {@link step}.
   *
   * Unlike {@link refundNow} this carries no double-payout judgement, and that is a
   * property of the leg: refund and claim spend the SAME output, so re-broadcasting
   * against one the client already claimed is a double-spend consensus rejects. The
   * Arkade side has no such backstop, where the lockup and the onchain payout are
   * different assets that really can both land.
   *
   * Manual anyway, because a `stuck` row may be stuck precisely because the client
   * already claimed, and an automatic sweep re-broadcasting a doomed double-spend every
   * cycle is noise an operator has to read past.
   *
   * No state is rewritten on success: the refund txid is recorded and the terminal
   * verdict left alone. Giving `stuck` an edge would hand rows a human parked back to
   * the automatic machinery.
   *
   * @returns the broadcast refund txid.
   * @throws when the refund cannot be attempted at all: no funding output on the row,
   * the client's claim already took it (the recovered preimage is in the message), the
   * row no longer rebuilds the funded script, or the fee at the CURRENT estimate would
   * leave a sub-dust output. Only the last is worth retrying, and only once fees fall.
   */
  async reclaimOnchainHtlc(id: string): Promise<string> {
    const { store, onchain } = this.deps
    const row = await store.get(id)
    if (!row.fundingTxid || row.fundingVout === null) {
      throw new Error(`swap ${id} has no funding txid/vout: nothing was ever broadcast to the onchain HTLC`)
    }

    // Before the witness read, which cannot say whose spend it found — and one of ours may be it.
    let waiting: string | null = null
    const tracked = trackedRefundTxids(row)
    const [latest] = tracked
    if (latest !== undefined) {
      const { outcome, txid } = await outcomeOfAny(onchain, tracked)
      if (outcome === 'confirmed') return txid
      if (outcome === 'mempool') waiting = latest
    }

    // Re-read the chain even though the operator asked for a refund. Not to
    // second-guess them about the double-spend — that is harmless here — but
    // because a matching claim means there is something strictly better to do
    // than broadcast: the claim leaf carries no locktime (src/onchain/htlc.ts),
    // so a client can still claim long after `htlcLocktime` and long after the
    // row went `stuck`, and when they have, the preimage on that witness is
    // exactly what the Arkade lockup needs. Surfacing it beats a broadcast
    // that could never confirm.
    const witness = await onchain.findSpendWitness({
      txid: row.fundingTxid,
      vout: row.fundingVout,
      outputScript: hex.decode(row.onchainPkScript),
    })
    const preimage = witness ? preimageFromClaimWitness(witness, row) : null
    if (preimage && paymentHashFromPreimage(preimage) === row.paymentHash) {
      throw new Error(
        `swap ${id}'s onchain HTLC was already claimed by the client, preimage ${hex.encode(preimage)} — ` +
          'a refund of it can never confirm; claim the Arkade lockup with that preimage instead',
      )
    }

    // Any OTHER witness falls through to a broadcast on purpose. That is the
    // case this command exists for: `whenRefundingOnchain` fails a row to
    // `stuck` on exactly this reading, and its likeliest cause is our own
    // earlier refund going out and the process dying before the transition
    // recorded it — same crash shape `recoverFunding` handles for funding.
    // Re-broadcasting then costs nothing: either it lands because the earlier
    // one never really did, or the node rejects it against the spend that
    // did, and the operator reads which from the error.

    // The SAME slot `tick()` takes: each attempt re-reads the fee rate, so two
    // interleaved pre-commit different txids and the row keeps the loser's.
    if (this.inFlight.has(id)) throw new Error(`swap ${id} is already being ticked; retry once that tick finishes`)
    this.inFlight.add(id)
    try {
      if (
        row.htlcRefundDelay &&
        row.fundingConfirmedAt !== null &&
        this.now() < unifiedRefundArmsAt(row.fundingConfirmedAt, row.htlcRefundDelay)
      ) {
        if (waiting !== null) return waiting
        throw new Error(`swap ${id}'s unilateral refund delay has not elapsed`)
      }
      // Replaced, not repeated: today's estimate can price below it. Null: too soon, it stands.
      if (waiting !== null) {
        return (await this.replaceOnchainHtlcRefund(row, row.fundingTxid, row.fundingVout)) ?? waiting
      }
      const attempt = await this.pushOnchainHtlcRefund(row, row.fundingTxid, row.fundingVout, {
        estimate: await onchain.estimateFeeRate(),
        previousFeeRate: null,
      })
      if (!attempt.broadcast) throw new Error(attempt.reason)
      return attempt.txid
    } finally {
      this.inFlight.delete(id)
    }
  }

  /**
   * Finish the job {@link pushOnchainHtlcRefund} starts: make the sats it
   * broadcast back to the solver actually spendable again.
   *
   * Broadcasting a refund only moves the money to the address
   * `OnchainSendBackend.newReceiveAddress` handed out; on a backend where that address
   * does not credit its own wallet, the reclaim is unfinished until this runs. A sweep
   * rather than a step of the refund because the deposit has to confirm first.
   *
   * ROW-INDEPENDENT, unlike every other sweep here: it reads no row and writes
   * none. The backend's own address is the whole input, and what is
   * outstanding at it is a question only the backend can answer — persisting a
   * per-row "settled?" flag would duplicate that answer in a place that can go
   * stale, to no end. It lives on this service anyway because this is where
   * the onchain backend and the refund that created the deposit both already
   * live, and it wants the same cadence as {@link refundSweep}.
   *
   * Empty on a backend that needs no settling — `settleReceiveAddress` is
   * optional, and LND does not implement it.
   */
  async settleRefundDeposits(): Promise<ReceiveSettlement[]> {
    return (await this.deps.onchain.settleReceiveAddress?.()) ?? []
  }

  private readonly step = stepFor<OnchainSendSwapRow['state'], OnchainSendSwapRow>(OnchainSendMachine, {
    quoted: (row) => this.whenQuoted(row),
    funded: (row) => this.whenFunded(row),
    funding_onchain: (row) => this.whenFundingOnchain(row),
    awaiting_claim: (row) => this.whenAwaitingClaim(row),
    claiming: (row) => this.whenClaiming(row),
    refunding_onchain: (row) => this.whenRefundingOnchain(row),
    claimed: null,
    refunded: null,
    refused: null,
    stuck: null,
  })

  private readsFor(row: OnchainSendSwapRow): TickReads {
    const { arkade, onchain } = this.deps
    const reads: TickReads = {
      lockupOutputs: null,
      canCosignRefund: this.deps.cosignOnchainTx !== undefined,
      now: this.now,
      providerKeyCurrent: () => providerKeyCurrent(row.providerPubkey, arkade.providerPubkey),
      checksLockupExpiry: () => this.deps.network !== 'regtest',
      maxLockupOutputs: () => MAX_LOCKUP_SPEND_INPUTS,
      lockups: async () => {
        const all = await arkade.findLockups(row.pkScript)
        const spendable = satsOutputs(all)
        reads.lockupOutputs = spendable
        reads.available = all
        return { held: all.reduce((sum, o) => sum + o.value, 0), spendable }
      },
      approved: async () => Boolean(await askApproval(this.deps.approvalGate, row.id, row.amountSats)),
      lockupHeld: () => this.lockupHeld(row, reads),
      payoutOutputs: () => onchain.findOutputs({ address: row.onchainAddress }),
      spend: async () => {
        if (!row.fundingTxid || row.fundingVout === null) {
          throw new Error(`swap ${row.id}: no funding outpoint recorded to look for a spend of`)
        }
        const spend = await onchain.findSpend({
          txid: row.fundingTxid,
          vout: row.fundingVout,
          outputScript: hex.decode(row.onchainPkScript),
        })
        if (!spend) return null
        const preimage = preimageFromClaimWitness(spend.witness, row)
        if (preimage || !row.unifiedHtlc) return { preimage }
        // The spend index may see our fee-paying refund before the tx status index does.
        if (trackedRefundTxids(row).includes(spend.txid) || paysCovenantRefund(row, spend)) {
          const confirmed = (await onchain.transactionOutcome(spend.txid)) === 'confirmed'
          return { preimage, covenantRefund: { txid: spend.txid, confirmed } }
        }
        return revealsCovenantRefund(this.deps.network, row, spend)
          ? { preimage, registeredRefund: { pkScript: row.unifiedHtlc.refundPkScript } }
          : { preimage }
      },
      fundingOutcome: async () => {
        if (!row.fundingTxid) throw new Error(`swap ${row.id}: no funding txid recorded to ask the outcome of`)
        return onchain.transactionOutcome(row.fundingTxid)
      },
      refundOutcome: () => outcomeOfAny(onchain, trackedRefundTxids(row)),
      lockupExpiresAt: () => this.lockupExpiresAt(row),
    }
    return reads
  }

  private async plan(row: OnchainSendSwapRow, reads: TickReads): Promise<OnchainSendAction> {
    const { onPlanned } = this.deps
    if (!onPlanned) return this.unlessLockupIsTaken(row, await planOnchainSend(row, reads))
    const recording = recordingOnchainReads(reads)
    const planned = await planOnchainSend(row, recording.reads)
    const next = await this.unlessLockupIsTaken(row, planned)
    const seen = {
      ...recording.seen,
      ...(planned.do === 'enter_funding' ? { ownsLockup: next === planned } : {}),
      ...(reads.available ? { available: reads.available } : {}),
    }
    let deadline: ReturnType<typeof setTimeout> | undefined
    await Promise.race([
      // Inside the chain, so a listener that throws before its first await is swallowed too.
      Promise.resolve()
        .then(() => onPlanned(row, next, seen))
        .catch(() => undefined),
      new Promise<void>((resolve) => (deadline = setTimeout(resolve, ON_PLANNED_DEADLINE_MS))),
    ])
    clearTimeout(deadline)
    return next
  }

  // The last gate before the funding: the lockup is taken for this swap alone, or the swap is refused.
  private async unlessLockupIsTaken(row: OnchainSendSwapRow, next: OnchainSendAction): Promise<OnchainSendAction> {
    if (next.do !== 'enter_funding' || !this.deps.claimCollateral) return next
    return (await this.deps.claimCollateral(row)) ? next : { do: 'fail', reason: COLLATERAL_ALREADY_ASSIGNED }
  }

  private async failAs(row: OnchainSendSwapRow, next: FailAction): Promise<false> {
    const { store } = this.deps
    if (next.lockupValue !== undefined) await store.patch(row.id, { onchain_lockup_value: next.lockupValue })
    await store.fail(row.id, row.state, next.reason)
    return false
  }

  private async whenQuoted(row: OnchainSendSwapRow): Promise<boolean> {
    const reads = this.readsFor(row)
    const next = await this.plan(row, reads)
    if (next.do === 'fail') return this.failAs(row, next)
    if (next.do !== 'adopt_lockup') return false
    const outputs = wasRead(reads.lockupOutputs, 'lockups')
    const [first] = outputs
    return this.deps.store.transition(row.id, 'quoted', 'funded', {
      onchain_lockup_txid: first?.txid ?? null,
      onchain_lockup_vout: first?.vout ?? null,
      onchain_lockup_value: outputs.reduce((sum, o) => sum + o.value, 0),
      lockup_outpoints: JSON.stringify(
        outputs.map(({ txid, vout, value, expiresAt }) => ({ txid, vout, value, expiresAt })),
      ),
    })
  }

  /** The adopted lockup's earliest batch expiry; regtest is exempt, as at the funding gate. */
  private lockupExpiresAt(row: OnchainSendSwapRow): number | undefined {
    if (this.deps.network === 'regtest' || row.lockupOutpoints === null) return undefined
    const expiries = (JSON.parse(row.lockupOutpoints) as { expiresAt?: number }[]).flatMap((o) =>
      o.expiresAt === undefined ? [] : [o.expiresAt],
    )
    return expiries.length > 0 ? Math.min(...expiries) : undefined
  }

  private async whenFunded(row: OnchainSendSwapRow): Promise<boolean> {
    const { store } = this.deps
    const next = await this.plan(row, this.readsFor(row))
    if (next.do === 'fail') return this.failAs(row, next)
    if (next.do !== 'enter_funding') return false
    if (!(await store.enterFunding(row.id))) return false
    return this.submitFunding(await store.get(row.id), true)
  }

  private async lockupHeld(row: OnchainSendSwapRow, reads?: TickReads): Promise<number> {
    const all = await this.deps.arkade.findLockups(row.pkScript)
    if (reads) reads.available = all
    // Sats outputs only, as at adoption: value on an asset vtxo a claim cannot spend is not cover.
    return satsOutputs(all).reduce((sum, o) => sum + o.value, 0)
  }

  /** Read again right before money moves: an approval wait or a failing `fund()` is time the client can spend unrolling it. */
  private async lockupShortfall(row: OnchainSendSwapRow): Promise<string | null> {
    return lockupShortfall(row, await this.lockupHeld(row))
  }

  private async whenFundingOnchain(row: OnchainSendSwapRow): Promise<boolean> {
    const { store } = this.deps
    const next = await this.plan(row, this.readsFor(row))
    if (next.do === 'record_funded') return store.transition(row.id, 'funding_onchain', 'awaiting_claim', {})
    if (next.do === 'publish_recorded' && row.fundingTx) return this.publishFunding(row, row.fundingTx, true)
    if (next.do === 'adopt_funding') {
      return store.transition(row.id, 'funding_onchain', 'awaiting_claim', {
        funding_txid: next.txid,
        funding_vout: next.vout,
      })
    }
    if (next.do === 'submit_funding') return this.submitFunding(row, false)
    return false
  }

  /** `fresh`: this tick's `enterFunding` took the lease with the entry, so no `fund()` can have run for the row. */
  private async submitFunding(row: OnchainSendSwapRow, fresh: boolean): Promise<boolean> {
    const { store, onchain } = this.deps
    // The HTLC carries the PAYOUT — the locked amount minus this corridor's
    // fee, persisted at quote time — never the full `amountSats` the client
    // locked at the Arkade covenant.
    // The exclusive right to broadcast, taken BEFORE broadcasting. Without it
    // two workers both pay the client's HTLC address from different UTXOs, and
    // the compare-and-swap below gates only the recording. `tick()`'s `inFlight`
    // set hides that within one process; a second worker does not have it.
    //
    // Losing is not a failure: another worker holds this swap, so yield.
    if (!fresh && !(await store.claimFundLease(row.id, 'funding_onchain'))) return false

    let signed
    try {
      if (!fresh && this.deps.claimCollateral && !(await this.deps.claimCollateral(row))) {
        await store.parkUnrecorded(row.id, COLLATERAL_ALREADY_ASSIGNED)
        return false
      }
      // Recheck after the lease and the recovery read, which may have adopted an existing payout.
      const refusal = this.fundingRefusal(row)
      if (refusal) return this.refuseFunding(row, fresh, refusal)
      const shortfallP = this.lockupShortfall(row)
      const feeP = capture(onchain.estimateFeeRate())
      const shortfall = await shortfallP
      if (shortfall) return this.refuseFunding(row, fresh, shortfall)
      // Rounded: fundPsbt's fee_tokens_per_vbyte is an integer, and the contract should not rest on the estimator returning one.
      const feeRateSatPerVbyte = Math.round(Math.max(unwrap(await feeP), MIN_RELAY_FEE_RATE))
      signed = await onchain.signFunding({
        address: row.onchainAddress,
        amountSats: row.payoutSats,
        feeRateSatPerVbyte,
      })
    } catch (error) {
      // Nothing is broadcast before the record below, so the next worker may sign afresh.
      await store.releaseFundLease(row.id)
      throw error
    }
    // Signing is time the window can close in. A re-drive's lease holder finishes what it started.
    const late = fresh ? this.fundingRefusal(row) : null
    if (late) return this.refuseFunding(row, fresh, late)
    if (!(await store.recordFundingTx(row.id, signed.tx))) return false
    return this.publishFunding(row, signed.tx, false)
  }

  private fundingRefusal(row: OnchainSendSwapRow): string | null {
    const floor = this.deps.arkade.boardingExitDelay
    if (row.unifiedHtlc && (!isValidBoardingDelay(floor) || row.unifiedHtlc.refundDelay < floor)) {
      return 'refused to fund: Bitcoin HTLC does not meet the current boarding exit delay'
    }
    return onchainFundingRefusal(row, {
      providerKeyCurrent: providerKeyCurrent(row.providerPubkey, this.deps.arkade.providerPubkey),
      nowSeconds: this.now(),
    })
  }

  /**
   * Only ever the recorded funding, so a resend cannot pay the HTLC twice. `recheck` on a re-drive, which may
   * come any time later: a recorded funding no chain has seen is parked once the gates have closed.
   */
  private async publishFunding(row: OnchainSendSwapRow, tx: string, recheck: boolean): Promise<boolean> {
    const { store, onchain } = this.deps
    const { txid, vout } = fundingOutputOf(tx, row)
    if ((await onchain.transactionOutcome(txid)) === 'unknown') {
      if (recheck) {
        const ownsCollateral = this.deps.claimCollateral === undefined || (await this.deps.claimCollateral(row))
        const refusal = ownsCollateral
          ? (this.fundingRefusal(row) ?? (await this.lockupShortfall(row)))
          : COLLATERAL_ALREADY_ASSIGNED
        if (refusal) {
          // An earlier broadcast may still land: its outpoint is what reclaims that leg.
          await store.transition(row.id, 'funding_onchain', 'stuck', {
            funding_txid: txid,
            funding_vout: vout,
            failure_reason: `${refusal}; recorded funding ${txid} was never seen on chain`,
          })
          return false
        }
      }
      await onchain.broadcastRaw(tx)
    }
    return store.transition(row.id, 'funding_onchain', 'awaiting_claim', { funding_txid: txid, funding_vout: vout })
  }

  /**
   * Off a recovered row a `fund()` that threw may still land, so that refusal parks for a human.
   * The transition before the release: the other order lets a second worker take the lease and fund.
   */
  private async refuseFunding(row: OnchainSendSwapRow, fresh: boolean, reason: string): Promise<false> {
    const { store } = this.deps
    if (!fresh) {
      await store.parkUnrecorded(row.id, reason)
      return false
    }
    if (await store.refuseUnrecorded(row.id, reason)) await store.releaseFundLease(row.id)
    return false
  }

  private async whenAwaitingClaim(row: OnchainSendSwapRow): Promise<boolean> {
    const { store } = this.deps
    const next = await this.plan(row, this.readsFor(row))
    if ((next.do === 'wait' || next.do === 'record_claim') && next.alert !== undefined) {
      this.onTickError?.(row.id, new Error(next.alert))
    }
    if (next.do === 'fail') return this.failAs(row, next)
    if (next.do === 'record_fill_confirmed') return this.recordFillConfirmed(row, next.at)
    if (next.do === 'start_refund') return store.transition(row.id, 'awaiting_claim', 'refunding_onchain', {})
    if (next.do === 'record_claim') {
      return store.transition(row.id, 'awaiting_claim', 'claiming', { preimage: next.preimage })
    }
    return false
  }

  private async whenClaiming(row: OnchainSendSwapRow): Promise<boolean> {
    const { store, arkade } = this.deps
    if (!row.preimage) {
      await store.fail(row.id, 'claiming', 'claiming state with no preimage')
      return false
    }
    return claimClientLockup({
      store,
      arkade,
      row,
      covenantRow: covenantRowFor(row),
      preimage: row.preimage,
      edge: { from: 'claiming', to: 'claimed' },
      now: this.now,
      refundDeadlineReached: async () => this.now() >= row.refundLocktime,
      readsDeadlineWithEvidence: false,
      recognisesOwnClaim: true,
      onTickError: (id, error) => this.onTickError?.(id, error),
    })
  }

  /**
   * The client never claimed the onchain HTLC past `htlcLocktime` — reclaim
   * the solver's own funds via the refund leaf `buildOnchainHtlc` already
   * builds. Rebuilds the HTLC FROM THE ROW rather than trusting live state,
   * same principle `covenantScriptFromRow` (src/send/arkadeOps.ts) documents
   * for the Arkade side.
   */
  private async whenRefundingOnchain(row: OnchainSendSwapRow): Promise<boolean> {
    const { store, onchain } = this.deps
    const next = await this.plan(row, this.readsFor(row))
    if ((next.do === 'wait' || next.do === 'replace_covenant_refund') && next.alert !== undefined) {
      this.onTickError?.(row.id, new Error(next.alert))
    }
    if (next.do === 'fail') return this.failAs(row, next)
    if (next.do === 'record_fill_confirmed') return this.recordFillConfirmed(row, next.at)
    if (next.do === 'record_refund') {
      return store.transition(row.id, 'refunding_onchain', 'refunded', { onchain_refund_txid: next.txid })
    }
    if (next.do === 'record_claim') {
      return store.transition(row.id, 'refunding_onchain', 'claiming', { preimage: next.preimage })
    }
    if (!row.fundingTxid || row.fundingVout === null) return false
    if (next.do === 'bump_refund') {
      await this.replaceOnchainHtlcRefund(row, row.fundingTxid, row.fundingVout)
      return false
    }
    if (next.do !== 'push_refund' && next.do !== 'replace_covenant_refund') return false

    // Tracked like one of ours, so whichever of the two confirms is recorded as the refund.
    const tracking =
      next.do === 'replace_covenant_refund' && !trackedRefundTxids(row).includes(next.txid)
        ? { ...row, onchainRefundPriorTxids: [...row.onchainRefundPriorTxids, next.txid] }
        : row
    const assisted = next.do === 'push_refund' && next.assisted === true
    const retry = assisted && row.onchainRefundTxid !== null
    if (retry && !bumpDue(row.onchainRefundBroadcastAt ?? row.updatedAt, this.now())) return false
    const attempt = await this.pushOnchainHtlcRefund(tracking, row.fundingTxid, row.fundingVout, {
      assisted,
      estimate: retry && row.onchainRefundFeeRate !== null ? row.onchainRefundFeeRate : await onchain.estimateFeeRate(),
      previousFeeRate: null,
    })
    if (attempt.broadcast) return false
    // `refunding_onchain` is recoverable, so a throw lets the next sweep read the rate again.
    const after = planRefundNotSent(row, this.now(), attempt)
    if (after.do === 'throw') throw new Error(after.message)
    if (after.do === 'fail') return this.failAs(row, after)
    return false
  }

  private async recordFillConfirmed(row: OnchainSendSwapRow, at: number): Promise<boolean> {
    await this.deps.store.patch(row.id, { funding_confirmed_at: at })
    return true
  }

  /** A rejected replacement throws safely: the version it would have replaced stays tracked. */
  private async replaceOnchainHtlcRefund(
    row: OnchainSendSwapRow,
    fundingTxid: string,
    fundingVout: number,
  ): Promise<string | null> {
    // A legacy row has neither column; its `updatedAt` is the pre-commit of its txid.
    const broadcastAt = row.onchainRefundBroadcastAt ?? row.updatedAt
    if (!bumpDue(broadcastAt, this.now())) return null
    const estimate = await this.deps.onchain.estimateFeeRate()
    // A version the backend never saw sets no fee to outbid: its broadcast threw after the pre-commit.
    const latest = row.onchainRefundTxid
    const unseen = latest !== null && (await this.deps.onchain.transactionOutcome(latest)) === 'unknown'
    const previousFeeRate = unseen ? null : (row.onchainRefundFeeRate ?? estimate)
    const attempt = await this.pushOnchainHtlcRefund(row, fundingTxid, fundingVout, { estimate, previousFeeRate })
    return attempt.broadcast ? attempt.txid : null
  }

  /**
   * Rebuild, size, sign and broadcast the solver's own refund spend of ONE
   * row's onchain HTLC.
   *
   * The single definition of "reclaim our own L1 sats", shared by the
   * automatic {@link whenRefundingOnchain} and the operator's
   * {@link reclaimOnchainHtlc} so the two can never drift on what that means —
   * the same reason {@link pushRefund} is shared by `refundSweep` and
   * {@link refundNow} on the Arkade side. Rebuilds the HTLC FROM THE ROW
   * rather than trusting live state, same principle `covenantScriptFromRow`
   * (src/send/arkadeOps.ts) documents for the Arkade side.
   *
   * Deliberately reads neither `row.state` nor whether the output has already
   * been spent: both are the caller's policy, and the two callers differ on
   * both. `fundingTxid`/`fundingVout` come in narrowed for the same reason —
   * a row without them never broadcast anything, and what to say about that
   * differs per caller.
   */
  private async pushOnchainHtlcRefund(
    row: OnchainSendSwapRow,
    fundingTxid: string,
    fundingVout: number,
    version: { estimate: number; previousFeeRate: number | null; assisted?: boolean },
  ): Promise<OnchainHtlcRefundAttempt> {
    const { onchain, signer, refundDestinationScript, network } = this.deps

    const htlc = onchainHtlcFor(network, row)
    if (hex.encode(htlc.pkScript) !== row.onchainPkScript) {
      // Unreachable by construction — same defensive check `arkadeOps.ts`'s
      // `assertScriptMatchesRow` makes for the Arkade side. Refusing to sign
      // against a script that doesn't match what was actually funded is the
      // safe failure.
      //
      // Nothing retryable about it either: this rebuild is a pure function of
      // columns that never change after the quote, so a second attempt hits
      // the identical mismatch. If it ever fires for real the row's script
      // parameters and the funded output have genuinely diverged, and only a
      // human reading both can say which one is wrong — hence a refusal that
      // says so, rather than a loop.
      return {
        broadcast: false,
        reason: 'onchain HTLC rebuilt from row does not match the funded pkScript',
        retry: false,
      }
    }

    const sizingParams = {
      htlc,
      fundingTxid,
      fundingVout,
      // The HTLC holds the PAYOUT (locked amount minus this corridor's fee),
      // so that — not `amountSats` — is what a reclaim is sized against.
      fundingValueSats: row.payoutSats,
      destinationScript: refundDestinationScript,
      payoutAmountSats: BigInt(row.payoutSats),
    }
    const assisted = version.assisted && 'assistedRefund' in htlc ? htlc : null
    const vsize = assisted ? assisted.assistedRefundVsize() : estimateRefundTxVsize(sizingParams)
    const capRate = (row.payoutSats - ONCHAIN_DUST_SATS) / vsize
    const deadline = onchainRefundConfirmDeadline(row.refundLocktime, this.lockupExpiresAt(row))
    // An assisted retry must reproduce the txid saved before the first cosign request.
    const feeRate =
      assisted && row.onchainRefundTxid !== null
        ? version.estimate
        : urgencyFeeRate(version.estimate, capRate, deadline, this.now())
    const fee = affordableFee(vsize, feeRate, row.payoutSats, ONCHAIN_DUST_SATS)
    if (fee === null) {
      // Capped at what leaves dust, so no later rate relays it; only batching would.
      return {
        broadcast: false,
        reason: `a ${row.payoutSats} sat HTLC cannot pay for its own ${vsize} vB refund and still clear the ${ONCHAIN_DUST_SATS} sat dust limit`,
        retry: true,
      }
    }
    const priorSize =
      'assistedRefund' in htlc &&
      row.fundingConfirmedAt !== null &&
      row.htlcRefundDelay &&
      row.onchainRefundBroadcastAt !== null &&
      row.onchainRefundBroadcastAt < unifiedRefundArmsAt(row.fundingConfirmedAt, row.htlcRefundDelay)
        ? htlc.assistedRefundVsize()
        : vsize
    const previous =
      version.previousFeeRate === null
        ? null
        : affordableFee(priorSize, version.previousFeeRate, row.payoutSats, ONCHAIN_DUST_SATS)
    // BIP125 rule 4 wants +1 sat/vB over an identical vsize; short of that the standing version already pays enough.
    if (previous !== null && fee - previous < vsize) {
      return {
        broadcast: false,
        reason: `refund at ${previous} sats stands: ${fee} is all the time left calls for, under the ${vsize} sat relay increment above it`,
        retry: true,
      }
    }

    const signed = assisted
      ? await signer.sign(assisted.assistedRefund({ txid: fundingTxid, vout: fundingVout, feeSats: fee }), [0])
      : await signOnchainRefundTx(
          buildOnchainRefundTx({ ...sizingParams, payoutAmountSats: BigInt(row.payoutSats - fee) }),
          signer,
        )
    if (assisted && row.onchainRefundTxid !== null && signed.id !== row.onchainRefundTxid) {
      throw new Error('refusing to change an assisted refund txid on retry')
    }
    // PRE-COMMITTED, here so both callers get it. Holding the id of a
    // broadcast that threw is the safe direction: `unknown`, then rebuild.
    await this.deps.store.patch(row.id, {
      onchain_refund_txid: signed.id,
      onchain_refund_prior_txids: [...new Set(trackedRefundTxids(row))].filter((txid) => txid !== signed.id).join(' '),
      onchain_refund_fee_rate: feeRate,
      onchain_refund_broadcast_at: this.now(),
    })
    if (assisted) {
      const { cosignOnchainTx } = this.deps
      if (!cosignOnchainTx) throw new Error('missing onchain cosigner')
      const txid = await cosignOnchainTx(base64.encode(signed.toPSBT()))
      if (txid !== signed.id) throw new Error(`arkd returned an unexpected refund txid, expected ${signed.id}`)
    } else {
      await onchain.broadcastRaw(hex.encode(signed.extract()))
    }
    return { broadcast: true, txid: signed.id }
  }
}
