/**
 * Send leg: the client gives up Arkade balance for an onchain UTXO, via a
 * solver-funded Taproot HTLC.
 *
 * The client locks up on Arkade, we fund the onchain HTLC, they claim it revealing
 * the preimage, we claim the Arkade lockup. We are exposed at the HTLC funding. Same
 * shape as `core/send.ts`, with the HTLC's own CLTV standing in for a BOLT11's final
 * delta and no routing budget to add.
 */

import {
  HOUR,
  MAX_BIP68_SECONDS,
  MINUTE,
  SEQUENCE_GRANULARITY_SECONDS,
  ceilToGranularity,
  isEncodableRelativeDelay,
  rawDelaySeconds,
} from './timelocks.js'
import type { Limits } from './limits.js'

/** How long a quoted swap stays fundable before it is considered abandoned. */
export const DEFAULT_ONCHAIN_LOCKUP_TIMEOUT = 15 * MINUTE

/** Solver policy default for `min_confirmations`. */
export const DEFAULT_MIN_CONFIRMATIONS = 1

/**
 * Shared by NAME AND VALUE with `@arkade-os/swap`'s `onchainHtlc.ts` — the client's
 * own `assertFundable` guardrail is written in terms of exactly these.
 */
export const ONCHAIN_SECONDS_PER_BLOCK = 600
export const ONCHAIN_CLAIM_MARGIN_SECONDS = 90 * MINUTE
export const ONCHAIN_ORDER_MARGIN_SECONDS = 2 * HOUR
export const MAX_MIN_CONFIRMATIONS = 6

/**
 * The FLOOR under `min_confirmations` (TLA+ F2). Zero accepts an HTLC still in a
 * mempool; negative SHORTENS `htlcLocktimeFor`'s window, moving the deadline the wrong
 * way. Unreachable from the wire, but the guard belongs at the domain boundary.
 */
export const MIN_MIN_CONFIRMATIONS = 1

/**
 * Bring a requested confirmation depth inside the policy range.
 *
 * Total: `undefined` and any non-finite value take the default, because a NaN survives
 * both `Math.min` and `Math.max`. Fractions truncate — rounding up would over-deliver
 * on the client's own guardrail arithmetic.
 */
export const clampMinConfirmations = (requested: number | undefined): number => {
  if (requested === undefined || !Number.isFinite(requested)) return DEFAULT_MIN_CONFIRMATIONS
  return Math.max(MIN_MIN_CONFIRMATIONS, Math.min(Math.trunc(requested), MAX_MIN_CONFIRMATIONS))
}
/** Taproot dust, not P2PKH's 546 — the refund destination is taproot. */
export const ONCHAIN_DUST_SATS = 330

/**
 * The onchain HTLC's CLTV deadline (absolute unix seconds, NOT a block height). Sized
 * so the client's guardrail passes with margin rather than at the boundary, where
 * clock skew would refuse it.
 */
export const htlcLocktimeFor = (minConfirmations: number, now: number): number =>
  now + minConfirmations * ONCHAIN_SECONDS_PER_BLOCK + 2 * ONCHAIN_CLAIM_MARGIN_SECONDS

/**
 * `htlcLocktime` matures against MEDIAN-TIME-PAST, which lags ~1h on mainnet. Arming
 * the refund at the bare deadline broadcasts a transaction Bitcoin rejects as
 * non-final, and widens the window for a client claim after we committed to refunding.
 */
export const HTLC_REFUND_MTP_MARGIN = 90 * MINUTE

/** Reorg depth (~6 blocks) under the solver's own L1 refund before the client's lockup goes back. */
export const CLIENT_LOCKUP_RELEASE_DELAY_SECONDS = 60 * MINUTE

/**
 * What the solver needs after learning `P` to get its Arkade claim landed (TLA+ F7).
 * A DEADLINE BUDGET, not a timeout: the room
 * {@link onchainRefundLocktimeFor} reserves so a last-instant client claim cannot
 * leave the solver without time to answer.
 */
export const ARKADE_CLAIM_WINDOW_SECONDS = 90 * MINUTE

/**
 * When the client's Arkade refund may open. Several lower bounds, latest wins; every
 * bound only RAISES the result, so the client's `timelock_order` guardrail cannot
 * break by adding one.
 *
 * The third bound is F7: the client's L1 claim leaf has no timelock, so they may claim
 * up to `htlcLocktime` plus the MTP margin, after which the solver holds `P` and must
 * claim before `refund_locktime` or the client takes both legs. Slack at today's
 * values — a guard that binds only if someone shrinks the margins.
 */
export const onchainRefundLocktimeFor = (htlcLocktime: number, unilateralClaimDelay: number, now: number): number => {
  const chainBound = htlcLocktime + 2 * ONCHAIN_ORDER_MARGIN_SECONDS
  // Converted, not added raw — the same bound, and the same reason, as `core/send.ts`'s
  // `unilateralBound`: a block-typed delay against a unix-seconds deadline collapses
  // this bound to nothing rather than merely blurring it.
  const serverIndependentBound = now + rawDelaySeconds(unilateralClaimDelay) + ONCHAIN_ORDER_MARGIN_SECONDS
  return Math.max(chainBound, serverIndependentBound, arkadeClaimDeadline(htlcLocktime))
}

/** The claim-answer bound {@link onchainRefundLocktimeFor} reserves: the last instant the solver may still need to spend the lockup. */
export const arkadeClaimDeadline = (htlcLocktime: number): number =>
  latestClaimArrival(htlcLocktime) + ARKADE_CLAIM_WINDOW_SECONDS

/**
 * By when the solver's L1 refund must confirm: a client claim replacing it later reveals `P` too
 * late to answer before `refundLocktime`, or before the lockup's batch is swept.
 */
export const onchainRefundConfirmDeadline = (refundLocktime: number, lockupExpiresAt?: number): number =>
  Math.min(refundLocktime, lockupExpiresAt ?? refundLocktime) - ARKADE_CLAIM_WINDOW_SECONDS

/** Mirrors the fee-bump ramp (`FEE_BUMP_RAMP_SECONDS` in solver-rails), which this package cannot import. */
export const LOCKUP_REFUND_CONFIRM_BUDGET = 2 * HOUR

/** The earliest batch expiry a lockup may have: room to arm the L1 refund, confirm it, then answer a claim. */
export const lockupExpiryFloor = (htlcLocktime: number): number =>
  htlcLocktime + HTLC_REFUND_MTP_MARGIN + LOCKUP_REFUND_CONFIRM_BUDGET + ARKADE_CLAIM_WINDOW_SECONDS

/**
 * A lockup inherits its inputs' batch expiry. Swept, nothing is left for the solver to claim
 * offchain while the client's refund still pays out, and the L1 claim leaf has no timelock, so
 * the lockup must outlive the solver's refund confirming. An absent expiry is not judged.
 */
export const expiryBeforeClaimDeadline = (
  outputs: readonly { expiresAt?: number }[],
  htlcLocktime: number,
): number | null => {
  const deadline = lockupExpiryFloor(htlcLocktime)
  const early = outputs.flatMap((o) => (o.expiresAt !== undefined && o.expiresAt < deadline ? [o.expiresAt] : []))
  return early.length > 0 ? Math.min(...early) : null
}

/**
 * The last instant a client claim can reach the chain. Named because the bound above
 * and `whenAwaitingClaim`'s runtime check must agree on it.
 */
export const latestClaimArrival = (htlcLocktime: number): number => htlcLocktime + HTLC_REFUND_MTP_MARGIN

/**
 * How long is left to claim the Arkade lockup now that `P` is known. Negative or small
 * means F7's loss window: the lockup can be pulled back while we hold their preimage.
 */
export const arkadeClaimTimeLeft = (refundLocktime: number, now: number): number => refundLocktime - now

export type OnchainSendAcceptanceRefusal = 'amount_out_of_range' | 'contract_version_unsupported'

export interface OnchainSendAcceptanceParams {
  amountSats: number
  limits: Limits
  unilateralClaimDelay: number
  boardingExitDelay?: number
  now: number
  minConfirmations?: number
  /** Quote the L1 leg as `UnifiedHTLC`, whose solver refund is a CSV from the fill's confirmation. */
  unifiedHtlc?: boolean
}

/** The solver's solo refund must open first, with room to confirm before the client's solo claim. */
export const UNIFIED_HTLC_CLAIM_HEADROOM_SECONDS = ceilToGranularity(ONCHAIN_ORDER_MARGIN_SECONDS)

export const isValidBoardingDelay = (delay: number | undefined): delay is number =>
  delay !== undefined && isEncodableRelativeDelay(delay) && delay <= MAX_BIP68_SECONDS

/**
 * When the solo refund opens for a fill that confirmed by `htlc_locktime`: the quote's terms are sized
 * on it. Only the fill's broadcast is bounded, so a CSV refund arms by {@link unifiedRefundArmsAt}.
 * Zero delay is the two-leaf HTLC, refundable at its CLTV.
 */
export const htlcRefundOpensAt = (row: { htlcLocktime: number; htlcRefundDelay?: number | null }): number =>
  row.htlcLocktime + (row.htlcRefundDelay ?? 0)

/** BIP68 compares MTP with MTP, so the lag {@link HTLC_REFUND_MTP_MARGIN} covers cancels: this is for jitter. */
export const BIP68_ARM_MARGIN_SECONDS = 2 * ONCHAIN_SECONDS_PER_BLOCK

export const unifiedRefundArmsAt = (fundingConfirmedAt: number, htlcRefundDelay: number): number =>
  fundingConfirmedAt + htlcRefundDelay + BIP68_ARM_MARGIN_SECONDS

/** What the stuck-funding alert leaves for the solver's own refund to confirm. */
export const REFUND_CONFIRM_BUDGET_SECONDS = 3 * ONCHAIN_SECONDS_PER_BLOCK

/**
 * A unified fill's two deadlines. `bumpBy`: the last confirm that leaves the CSV refund room to confirm
 * before {@link onchainRefundConfirmDeadline}. `noReturn`: past it the refund cannot open before
 * `refundLocktime`, when the client may take back the Arkade lockup.
 */
export const unifiedFillDeadlines = (
  row: { refundLocktime: number; htlcRefundDelay: number },
  lockupExpiresAt?: number,
): { bumpBy: number; noReturn: number } => ({
  bumpBy:
    onchainRefundConfirmDeadline(row.refundLocktime, lockupExpiresAt) -
    row.htlcRefundDelay -
    REFUND_CONFIRM_BUDGET_SECONDS,
  noReturn: row.refundLocktime - row.htlcRefundDelay,
})

export type OnchainSendAcceptance =
  | {
      accept: true
      refundLocktime: number
      htlcLocktime: number
      minConfirmations: number
      lockupDeadline: number
      htlcRefundDelay?: number
      htlcClaimDelay?: number
    }
  | { accept: false; reason: OnchainSendAcceptanceRefusal }

/** The pure quote-time gate: servable amount, and the deadlines the quote carries. */
export const evaluateOnchainSendAcceptance = (params: OnchainSendAcceptanceParams): OnchainSendAcceptance => {
  if (params.amountSats < params.limits.minSats || params.amountSats > params.limits.maxSats) {
    return { accept: false, reason: 'amount_out_of_range' }
  }
  const minConfirmations = clampMinConfirmations(params.minConfirmations)
  const htlcLocktime = htlcLocktimeFor(minConfirmations, params.now)
  let htlcRefundDelay: number | undefined
  if (params.unifiedHtlc) {
    // arkd cosigns a fresh Bitcoin fill under its boarding policy. Only unrolled VTXOs use the exit delay.
    const { boardingExitDelay } = params
    if (!isValidBoardingDelay(boardingExitDelay)) {
      return { accept: false, reason: 'contract_version_unsupported' }
    }
    htlcRefundDelay = Math.max(
      boardingExitDelay,
      ceilToGranularity(htlcLocktime - params.now + ONCHAIN_CLAIM_MARGIN_SECONDS) + SEQUENCE_GRANULARITY_SECONDS,
    )
  }
  const refundLocktime = onchainRefundLocktimeFor(
    htlcRefundOpensAt({ htlcLocktime, htlcRefundDelay }),
    params.unilateralClaimDelay,
    params.now,
  )
  if (
    htlcRefundDelay !== undefined &&
    (htlcRefundDelay + UNIFIED_HTLC_CLAIM_HEADROOM_SECONDS > MAX_BIP68_SECONDS ||
      refundLocktime - params.now > MAX_BIP68_SECONDS ||
      refundLocktime > 0xffffffff)
  ) {
    return { accept: false, reason: 'contract_version_unsupported' }
  }
  return {
    accept: true,
    refundLocktime,
    htlcLocktime,
    minConfirmations,
    lockupDeadline: params.now + DEFAULT_ONCHAIN_LOCKUP_TIMEOUT,
    ...(htlcRefundDelay === undefined
      ? {}
      : { htlcRefundDelay, htlcClaimDelay: htlcRefundDelay + UNIFIED_HTLC_CLAIM_HEADROOM_SECONDS }),
  }
}

/** Re-evaluated immediately before funding the onchain HTLC — not at quote time. */
export const MIN_ONCHAIN_FUND_WINDOW = 90 * MINUTE

export type OnchainSendFundingDecision = { fund: true } | { fund: false; reason: string }

/**
 * Two bounds, and the refund one cannot stand in for the HTLC one:
 * {@link onchainRefundLocktimeFor} puts `refundLocktime` at least
 * `2 * ONCHAIN_ORDER_MARGIN_SECONDS` past `htlcLocktime`, so it first fires hours
 * INTO the window where the HTLC's claim and refund leaves are both live. The
 * second bound is `@arkade-os/swap`'s own `claim_window_too_short`, which the
 * client evaluates on WALL CLOCK — MTP lags, so reading it here would put the
 * deadline later than the rule being mirrored.
 */
export const evaluateOnchainSendFunding = (params: {
  refundLocktime: number
  htlcLocktime: number
  minConfirmations: number
  now: number
}): OnchainSendFundingDecision => {
  if (params.now >= params.refundLocktime - MIN_ONCHAIN_FUND_WINDOW) {
    return { fund: false, reason: 'refused to fund: refund window closing' }
  }
  const claimWindow = params.minConfirmations * ONCHAIN_SECONDS_PER_BLOCK + ONCHAIN_CLAIM_MARGIN_SECONDS
  if (params.htlcLocktime - params.now <= claimWindow) {
    return {
      fund: false,
      reason:
        `refused to fund: ${params.htlcLocktime - params.now}s to htlc_locktime ${params.htlcLocktime} is inside ` +
        `the ${claimWindow}s a ${params.minConfirmations}-confirmation claim needs — the client's arkade lockup is ` +
        `untouched and refunds at ${params.refundLocktime}`,
    }
  }
  return { fund: true }
}
