import { ONCHAIN_SEND } from '@arkade-os/solver-next/domain/swap/routes.js'
import { RouteLegs } from '@arkade-os/solver-next/application/route_legs.js'
import type { SwapNetwork } from '@arkade-os/solver-core/core/networks.js'
import {
  ARKADE_CLAIM_WINDOW_SECONDS,
  DEFAULT_ONCHAIN_LOCKUP_TIMEOUT,
  HTLC_REFUND_MTP_MARGIN,
  evaluateOnchainSendFunding,
} from '@arkade-os/solver-core/core/onchainSend.js'
import {
  lockupShortfall,
  onchainFundingRefusal,
  planOnchainSend,
  type OnchainSendAction,
  type OnchainSendReads,
} from '@arkade-os/solver-core/core/onchainSendPlan.js'
import { rawDelaySeconds } from '@arkade-os/solver-core/core/timelocks.js'
import { FUND_LEASE_TTL_SECONDS, type OnchainSendSwapRow } from '@arkade-os/solver-corridors/db/onchainSwaps.js'
import { providerKeyCurrent } from '@arkade-os/solver-corridors/legs/arkadeLockup.js'
import type { OnchainSendReadsSeen } from '@arkade-os/solver-corridors/send/onchainReadsSeen.js'
import { ReasonCode } from '@arkade-os/solver-next/domain/shared/reason.js'
import { SwapId } from '@arkade-os/solver-next/domain/shared/ids.js'
import { OutputScript } from '@arkade-os/solver-next/domain/shared/output_script.js'
import { Duration, Timestamp } from '@arkade-os/solver-next/domain/shared/time.js'
import { Txid } from '@arkade-os/solver-next/domain/shared/txid.js'
import {
  OnchainSendRowState,
  swapFromOnchainSendRow,
} from '@arkade-os/solver-next/infrastructure/db/onchain_send_row.js'
import {
  OnchainSendFailure,
  OnchainSendStepKind,
  OnchainSendWay,
  collapseWays,
  asStep,
  onchainSendStep,
  type OnchainSendStep,
} from '@arkade-os/solver-next/infrastructure/db/onchain_send_step.js'
import { MODEL_WORDS } from '@arkade-os/solver-next/infrastructure/db/reason_words.js'
import { Cover, FromArkadeLockupReader } from '@arkade-os/solver-next/infrastructure/legs/from_arkade_lockup_reader.js'
import { ToOnchainHtlcReader } from '@arkade-os/solver-next/infrastructure/legs/to_onchain_htlc_reader.js'
import type { ClientLockupContract, FundedOutput } from '@arkade-os/solver-next/ports/arkade.js'
import type { HtlcSpend, PayoutHtlc } from '@arkade-os/solver-next/ports/onchain.js'
import { clientLockupOutput, withTxid } from './shadowReads.js'
import { shadowReport } from './shadowReport.js'

export interface OnchainSendShadowDeps {
  readonly providerPubkey: () => string
  readonly network: SwapNetwork
  readonly maxLockupOutputs: number
  readonly now: () => number
  readonly log: (line: string) => void
  /** Differences and failures, once each: they reach a person. */
  readonly alert: (line: string) => void
}

/** Batches on regtest expire sooner than any claim deadline, so nothing there is weighed against them. */
const NO_BATCH_DEADLINES: SwapNetwork = 'regtest'

class NotRead extends Error {}

const notRead = (what: string): never => {
  throw new NotRead(`today's planner did not read ${what}`)
}

/** A check that needs a read today's planner did not make recognises nothing. */
const unlessNotRead = async <T>(check: () => Promise<T>): Promise<T | null> => {
  try {
    return await check()
  } catch (error) {
    if (error instanceof NotRead) return null
    throw error
  }
}

const adopted = (row: OnchainSendSwapRow): boolean =>
  row.state !== OnchainSendRowState.Quoted && row.state !== OnchainSendRowState.Refused

const contractOf = (row: OnchainSendSwapRow): ClientLockupContract => ({
  id: SwapId.of(row.id),
  outputScript: OutputScript.of(row.pkScript),
  amountSats: row.amountSats,
  // A row adopted before the value was kept locked the amount: only that is ever adopted.
  lockedSats: adopted(row) ? (row.onchainLockupValue ?? row.amountSats) : null,
  adopted: adopted(row) && row.lockupOutpoints !== null ? (JSON.parse(row.lockupOutpoints) as FundedOutput[]) : null,
  quotedAt: Timestamp.ofUnixSeconds(row.createdAt),
  quotedRefundOpensAt: Timestamp.ofUnixSeconds(row.refundLocktime),
  refundLocktime: row.refundLocktime,
  refundWithoutReceiverDelay: row.refundWithoutReceiverDelay,
})

const batchExpiry = (row: OnchainSendSwapRow, network: SwapNetwork): number | null => {
  if (network === NO_BATCH_DEADLINES || row.lockupOutpoints === null) return null
  const expiries = (JSON.parse(row.lockupOutpoints) as { expiresAt?: number }[]).flatMap((output) =>
    output.expiresAt === undefined ? [] : [output.expiresAt],
  )
  return expiries.length > 0 ? Math.min(...expiries) : null
}

const refundSent = (row: OnchainSendSwapRow): boolean =>
  row.onchainRefundTxid !== null || row.onchainRefundPriorTxids.length > 0

const htlcOf = (row: OnchainSendSwapRow, network: SwapNetwork): PayoutHtlc => ({
  id: SwapId.of(row.id),
  payoutSats: row.payoutSats,
  refundLocktime: Timestamp.ofUnixSeconds(row.htlcLocktime),
  refundCsvDelay: row.htlcRefundDelay == null ? null : Duration.seconds(row.htlcRefundDelay),
  minConfirmations: row.minConfirmations,
  funding: row.fundingTxid === null ? null : { txid: Txid.of(row.fundingTxid), vout: row.fundingVout },
  isFundingSigned: row.fundingTx !== null,
  fundingStartedAt: Timestamp.ofUnixSecondsOrNull(row.fundStartedAt),
  fundingConfirmedAt: Timestamp.ofUnixSecondsOrNull(row.fundingConfirmedAt ?? null),
  isRefundSent: refundSent(row),
  depositRefundOpensAt: Timestamp.ofUnixSeconds(row.refundLocktime),
  depositBatchExpiresAt: Timestamp.ofUnixSecondsOrNull(batchExpiry(row, network)),
})

type Spend = NonNullable<OnchainSendReadsSeen['spend']>
const spendOf = ({ preimage, covenantRefund, registeredRefund }: Spend): HtlcSpend => ({
  preimage,
  ...(covenantRefund ? { refundToUs: withTxid(covenantRefund) } : {}),
  ...(registeredRefund ? { refundedOffchain: { outputScript: OutputScript.of(registeredRefund.pkScript) } } : {}),
})

const plainSats = (outputs: readonly { value: number; assets?: readonly unknown[] }[]): number =>
  outputs.reduce((sum, output) => (output.assets?.length ? sum : sum + output.value), 0)

const FILLS: readonly string[] = [
  OnchainSendWay.EnterFunding,
  OnchainSendWay.SubmitFunding,
  OnchainSendWay.PublishRecorded,
]
/** The differences this shadow recognises, under their names in `packages/solver-next/DIFFERENCES.md`. */
export const OnPurpose = {
  RefundAloneEarly: 'the client could refund alone before the quoted refund: refused as a Lightning send is',
  LockupChanged: 'the lockup is no longer the outputs adopted: nothing is funded against it',
  BatchExpiresTooSoon: 'the batch of the lockup expires too soon: weighed at funding too, not only at adoption',
  RefundsTooClose: 'the client refund opens under 4h after ours: the order of the timelocks is checked at funding too',
  ResendParked: 'a funding sent again after the gates closed is parked: the orchestrator does that after the planner',
  FundingLeased:
    'a funding another pass may be signing waits out its lease: the orchestrator yields there after the planner',
  RefundRecordedAtOnce: 'a confirmed refund that anyone may send is recorded at once, not a pass later',
  RefundWaitsAsLater:
    'an unconfirmed refund that anyone may send, before ours is due: waits as today does one pass later',
  RefundNotOpen: 'a refund not open yet is not sent: it is not final',
  LateClaimWarned: 'a late claim found while refunding is warned too',
  ClaimingNoPreimage: 'claiming without a preimage fails, as the orchestrator fails it',
} as const

const DETAILS = ['alert', 'lockupValue', 'txid', 'vout', 'preimage', 'at'] as const
const CLAIM_RACE = 'claim race'

/**
 * Asks the new model what it would do with a `send_onchain_swap` row and logs where that differs from what
 * today's planner decided. It answers the new model only from what today's planner read on this tick, and
 * reads nothing itself. It holds no way to fund, claim, refund or write.
 */
export const createOnchainSendShadow = (deps: OnchainSendShadowDeps) => {
  const report = shadowReport('onchain_send_shadow', deps.log, deps.alert)

  const keyStillOurs = (row: OnchainSendSwapRow, seen: OnchainSendReadsSeen): boolean =>
    seen.providerKeyCurrent ?? providerKeyCurrent(row.providerPubkey, deps.providerPubkey())

  const legsOver = (row: OnchainSendSwapRow, seen: OnchainSendReadsSeen) => {
    const to = new ToOnchainHtlcReader(
      { htlc: async () => htlcOf(row, deps.network) },
      {
        outputsAt: async () => (seen.payoutOutputs ?? notRead('the payout address')).map(withTxid),
        spendOf: async () => {
          if (seen.spend === undefined) return notRead('the spend of the HTLC')
          return seen.spend === null ? null : spendOf(seen.spend)
        },
        fundingOutcome: async () => seen.fundingOutcome ?? notRead('the funding'),
        refundOutcome: async () => {
          const { outcome, txid } = seen.refundOutcome ?? notRead('our refunds')
          return { outcome, txid: txid === null ? null : Txid.of(txid) }
        },
      },
      { boardingExitDelay: async () => notRead('the boarding exit delay') },
    )
    const from = new FromArkadeLockupReader(
      { contract: async () => contractOf(row) },
      {
        available: async () => (seen.available ?? notRead('the lockup')).map(clientLockupOutput),
        isClaimKeyCurrent: () => keyStillOurs(row, seen),
        canClaimExpiredBatch: () => deps.network === NO_BATCH_DEADLINES,
        refundOpensAt: async () => Timestamp.ofUnixSeconds(row.refundLocktime),
        unilateralRefundDelay: () => Duration.seconds(rawDelaySeconds(row.refundWithoutReceiverDelay)),
      },
      {
        maxLockupOutputs: deps.maxLockupOutputs,
        maxLockupWait: Duration.seconds(DEFAULT_ONCHAIN_LOCKUP_TIMEOUT),
        isExpiryRequired: false,
        cover: Cover.PlainOutputs,
        neededUntil: (swap) => to.depositNeededUntil(swap),
      },
    )
    return { from, to }
  }

  // Today's planner over the same answers, for a difference that is today's own step one pass later.
  const todayOver = (row: OnchainSendSwapRow, seen: OnchainSendReadsSeen, now: number): OnchainSendReads => ({
    now: () => now,
    providerKeyCurrent: () => keyStillOurs(row, seen),
    checksLockupExpiry: () => deps.network !== NO_BATCH_DEADLINES,
    maxLockupOutputs: () => deps.maxLockupOutputs,
    lockups: async () => seen.lockups ?? notRead('the lockup'),
    approved: async () => seen.approved ?? notRead('the approval'),
    lockupHeld: async () => seen.lockupHeld ?? notRead('the lockup'),
    payoutOutputs: async () => seen.payoutOutputs ?? notRead('the payout address'),
    spend: async () => (seen.spend === undefined ? notRead('the spend of the HTLC') : seen.spend),
    fundingOutcome: async () => seen.fundingOutcome ?? notRead('the funding'),
    refundOutcome: async () => seen.refundOutcome ?? notRead('our refunds'),
    lockupExpiresAt: () => batchExpiry(row, deps.network) ?? undefined,
  })

  /** The listed difference this one is, recognised as `onchainSendVsToday.test.ts` recognises each, or null. */
  const differsOnPurpose = async (
    row: OnchainSendSwapRow,
    old: OnchainSendAction,
    seen: OnchainSendReadsSeen,
    ours: OnchainSendStep,
    now: number,
  ): Promise<string | null> => {
    const { state } = row
    const why = ours.reason ?? null
    const failed = ours.kind === OnchainSendStepKind.Fail
    const fundingAsked = state === OnchainSendRowState.Funded || state === OnchainSendRowState.FundingOnchain
    const claimWindow = evaluateOnchainSendFunding({ ...row, refundLocktime: Infinity, now })
    const tooLittleToClaim = claimWindow.fund
      ? null
      : claimWindow.reason.replace(/refunds at \S+$/, `refunds at ${row.refundLocktime}`)
    // A lockup another swap took is refused after the planner chose to fund: the planner's step is still a fill.
    const fill = FILLS.includes(old.do) || seen.ownsLockup !== undefined

    if (fundingAsked && why === MODEL_WORDS[ReasonCode.UnilateralRefundTooEarly]) {
      const early = rawDelaySeconds(row.refundWithoutReceiverDelay) < row.refundLocktime - row.createdAt
      if (early) return OnPurpose.RefundAloneEarly
    }
    if (fundingAsked && fill && failed) {
      const { from } = legsOver(row, seen)
      const deadline = await unlessNotRead(async () => {
        const refundOpensAt = Timestamp.ofUnixSeconds(row.refundLocktime)
        const at = Timestamp.ofUnixSeconds(now)
        return (await from.payDeadline(swapFromOnchainSendRow(row), refundOpensAt, at)).toUnixSeconds()
      })
      if (deadline !== null) {
        const byBatch = deadline < row.refundLocktime && deadline !== now
        const windowClosing = why === OnchainSendFailure.RefundWindowClosing
        const endsTooSoon = why === OnchainSendFailure.LockupEndsTooSoon
        if (windowClosing && deadline === now) return OnPurpose.LockupChanged
        if ((windowClosing || endsTooSoon) && byBatch) return OnPurpose.BatchExpiresTooSoon
        const tooClose = row.htlcLocktime + (row.htlcRefundDelay ?? 0) + ONCHAIN_SEND.windows.refundMargin.toSeconds()
        if (endsTooSoon && row.refundLocktime < tooClose) return OnPurpose.RefundsTooClose
      }
    }
    if (state === OnchainSendRowState.FundingOnchain && old.do === OnchainSendWay.SubmitFunding) {
      const leasedAt = row.fundingTx === null ? row.fundStartedAt : null
      const isLeased = leasedAt !== null && now < leasedAt + FUND_LEASE_TTL_SECONDS
      if (isLeased && ours.kind === OnchainSendStepKind.Wait) return OnPurpose.FundingLeased
    }
    if (state === OnchainSendRowState.FundingOnchain && FILLS.includes(old.do) && failed && why !== null) {
      const shortfall = seen.available ? lockupShortfall(row, plainSats(seen.available)) : null
      const gate = { providerKeyCurrent: keyStillOurs(row, seen), nowSeconds: now }
      const today = onchainFundingRefusal(row, gate) ?? shortfall
      if (today !== null && [today, tooLittleToClaim, shortfall].includes(why)) return OnPurpose.ResendParked
    }
    if (state === OnchainSendRowState.AwaitingClaim && old.do === OnchainSendWay.StartRefund) {
      const anyoneMaySend = seen.spend?.covenantRefund
      if (anyoneMaySend?.confirmed) {
        const recorded = ours.kind === OnchainSendStepKind.RecordRefund && ours.txid === anyoneMaySend.txid
        if (recorded) return OnPurpose.RefundRecordedAtOnce
      } else if (anyoneMaySend) {
        const refunding = { ...row, state: OnchainSendRowState.RefundingOnchain }
        const later = await unlessNotRead(() => planOnchainSend(refunding, todayOver(row, seen, now)))
        if (later !== null && JSON.stringify(ours) === JSON.stringify(asStep(later)))
          return OnPurpose.RefundWaitsAsLater
      }
    }
    if (state === OnchainSendRowState.RefundingOnchain) {
      const notOpen = !row.htlcRefundDelay && now < row.htlcLocktime + HTLC_REFUND_MTP_MARGIN
      if (notOpen && old.do === OnchainSendWay.PushRefund && ours.kind === OnchainSendStepKind.Wait)
        return OnPurpose.RefundNotOpen
      if (old.do === OnchainSendStepKind.RecordClaim && ours.kind === OnchainSendStepKind.RecordClaim) {
        const sameClaim = ours.preimage === old.preimage && ours.alert?.startsWith(CLAIM_RACE)
        if (sameClaim && row.refundLocktime - now < ARKADE_CLAIM_WINDOW_SECONDS) return OnPurpose.LateClaimWarned
      }
    }
    if (state === OnchainSendRowState.Claiming && old.do === OnchainSendStepKind.ClaimLockup) {
      const noPreimage = why === OnchainSendFailure.ClaimingNoPreimage && swapFromOnchainSendRow(row).preimage === null
      if (noPreimage) return OnPurpose.ClaimingNoPreimage
    }
    return null
  }

  return {
    counts: report.counts,
    onPurposeBy: report.onPurposeBy,

    /** Never throws: a shadow that fails is counted, and today's code goes on as if it were not there. */
    async compare(row: OnchainSendSwapRow, old: OnchainSendAction, seen: OnchainSendReadsSeen): Promise<void> {
      try {
        const now = seen.now ?? deps.now()
        const before = swapFromOnchainSendRow(row)
        const gates = {
          isApproved: async () => seen.approved ?? notRead('the approval'),
          // Taking the lockup is an action, and it follows a decision to fund. Where today's code did not
          // get that far it is let through, so a fill only the model reaches shows as a difference.
          takeDeposit: async () => seen.ownsLockup ?? true,
        }
        const at = Timestamp.ofUnixSeconds(now)
        const decision = await new RouteLegs(ONCHAIN_SEND, legsOver(row, seen), gates).decide(before, at)
        const ours = onchainSendStep(before, decision, at)
        const said: OnchainSendStep = collapseWays(old)
        const other = DETAILS.filter((detail) => said[detail] !== ours[detail])
        const sameWords = said.kind === ours.kind && (said.reason ?? null) === (ours.reason ?? null)
        const same = sameWords && other.length === 0
        const listed = same ? null : await differsOnPurpose(row, old, seen, ours, now)
        if (listed !== null) return report.onPurpose(listed)
        const next = sameWords && !same ? `${ours.kind} (other ${other.join(', ')})` : ours.kind
        report.compared(row, { kind: said.kind, reason: said.reason }, { kind: next, reason: ours.reason })
      } catch (error) {
        if (error instanceof NotRead) return report.skipped()
        report.failed(row, error)
      }
    },
  }
}
