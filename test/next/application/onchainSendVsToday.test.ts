import { BoardingExitDelay } from '@arkade-os/solver-next/domain/contract/onchain_boarding_delay.js'
import { ONCHAIN_SEND } from '@arkade-os/solver-next/domain/swap/routes.js'
import { RouteLegs } from '@arkade-os/solver-next/application/route_legs.js'
import { readFileSync } from 'node:fs'
import { ReasonCode } from '@arkade-os/solver-next/domain/shared/reason.js'
import { MODEL_WORDS } from '@arkade-os/solver-next/infrastructure/db/reason_words.js'
import { describe, expect, it } from 'vitest'
import { sha256 } from '@noble/hashes/sha2.js'
import { hex } from '@scure/base'
import { evaluateOnchainSendFunding } from '@arkade-os/solver-core/core/onchainSend.js'
import {
  lockupShortfall,
  onchainFundingRefusal,
  planOnchainSend,
  type OnchainSendAction,
  type OnchainSendPlanRow,
  type OnchainSendReads,
} from '@arkade-os/solver-core/core/onchainSendPlan.js'
import { COLLATERAL_ALREADY_ASSIGNED } from '@arkade-os/solver-core/core/sendCollateral.js'
import { rawDelaySeconds } from '@arkade-os/solver-core/core/timelocks.js'
import { FromArkadeLockupReader } from '@arkade-os/solver-next/infrastructure/legs/from_arkade_lockup_reader.js'
import { ToOnchainHtlcReader } from '@arkade-os/solver-next/infrastructure/legs/to_onchain_htlc_reader.js'
import {
  swapFromOnchainSendRow,
  type OnchainSendSwapRecord,
} from '@arkade-os/solver-next/infrastructure/db/onchain_send_row.js'
import {
  OnchainSendFailure,
  collapseWays,
  asStep,
  onchainSendStep,
  type OnchainSendStep,
} from '@arkade-os/solver-next/infrastructure/db/onchain_send_step.js'
import type { ClientLockupContract } from '@arkade-os/solver-next/ports/arkade.js'
import type { HtlcSpend, PayoutHtlc, TxOutcome } from '@arkade-os/solver-next/ports/onchain.js'
import { t, d } from '../domain/support.js'
import { Timestamp } from '@arkade-os/solver-next/domain/shared/time.js'
import { fromToday, type TodaysOutput, withTxid } from './support.js'
import { Txid } from '@arkade-os/solver-next/domain/shared/txid.js'
import { SwapId } from '@arkade-os/solver-next/domain/shared/ids.js'
import { OutputScript } from '@arkade-os/solver-next/domain/shared/output_script.js'

const MINUTE = 60
const HOUR = 60 * MINUTE
const NOW = 1_800_000_000
const AMOUNT = 10_030
const PAYOUT = 10_000
/** A delayed refund's `htlc_refund_delay`: a whole number of 512-second units. */
const DELAY = 34 * 512
const P = new Uint8Array(32).fill(9)
const HASH = hex.encode(sha256(P))
const LIVE = ['quoted', 'funded', 'funding_onchain', 'awaiting_claim', 'claiming', 'refunding_onchain'] as const
const OVER = ['claimed', 'refunded', 'refused', 'stuck'] as const

type Adopted = { txid: string; vout: number; value: number; expiresAt?: number }

interface Situation {
  state: (typeof LIVE)[number] | (typeof OVER)[number]
  createdAt: number
  confirmations: number
  htlcLocktime: number
  refundCsvDelay: number | null
  refundLocktime: number
  outputs: TodaysOutput[]
  /** Null on a row adopted before the outputs were kept. */
  adopted: Adopted[] | null
  lockedSats: number | null
  network: string
  keyStillOurs: boolean
  approved: boolean
  rawRefundAloneDelay: number
  funding: { txid: string; vout: number | null } | null
  fundingTx: string | null
  fundStartedAt: number | null
  fundingConfirmedAt: number | null
  fundingOutcome: TxOutcome
  payoutOutputs: { txid: string; vout: number; valueSats: number }[]
  spend: HtlcSpend | null
  refundTxids: string[]
  refundOutcome: { outcome: TxOutcome; txid: string | null }
  preimageOnRow: string | null
}

// Built once and pointed at one situation at a time.
let s: Situation

const total = (outputs: readonly { value: number }[]): number => outputs.reduce((sum, o) => sum + o.value, 0)
const plain = (outputs: readonly TodaysOutput[]) => outputs.filter((o) => !o.assets?.length)
const funded = (s: Situation): boolean => s.state !== 'quoted' && s.state !== 'refused'

const batchExpiry = (s: Situation): number | undefined => {
  if (s.network === 'regtest' || s.adopted === null) {
    return undefined
  }
  const expiries = s.adopted.flatMap((o) => (o.expiresAt === undefined ? [] : [o.expiresAt]))
  return expiries.length > 0 ? Math.min(...expiries) : undefined
}

const rowOf = (s: Situation) => {
  const [current = null, ...prior] = s.refundTxids
  return {
    id: 'swap-1',
    state: s.state,
    createdAt: s.createdAt,
    updatedAt: NOW - 1,
    paymentHash: HASH,
    amountSats: AMOUNT,
    payoutSats: PAYOUT,
    refundLocktime: s.refundLocktime,
    htlcLocktime: s.htlcLocktime,
    htlcRefundDelay: s.refundCsvDelay,
    fundingConfirmedAt: s.fundingConfirmedAt,
    minConfirmations: s.confirmations,
    onchainLockupTxid: funded(s) ? 'tx0' : null,
    onchainLockupVout: funded(s) ? 0 : null,
    onchainLockupValue: funded(s) ? s.lockedSats : null,
    lockupOutpoints: funded(s) && s.adopted !== null ? JSON.stringify(s.adopted) : null,
    fundingTxid: s.funding?.txid ?? null,
    fundingVout: s.funding?.vout ?? null,
    fundingTx: s.fundingTx,
    fundStartedAt: s.fundStartedAt,
    onchainRefundTxid: current,
    onchainRefundPriorTxids: prior,
    preimage: s.preimageOnRow,
    claimArkTxid: s.state === 'claimed' ? 'claim' : null,
    refundArkTxid: null,
    refundOutcome: null,
    failureReason: s.state === 'refused' || s.state === 'stuck' ? 'gave up' : null,
    rfqId: null,
  } satisfies OnchainSendSwapRecord & OnchainSendPlanRow & Record<string, unknown>
}

const READS: OnchainSendReads = {
  now: () => NOW,
  providerKeyCurrent: () => s.keyStillOurs,
  checksLockupExpiry: () => s.network !== 'regtest',
  maxLockupOutputs: () => 4,
  lockups: async () => ({ held: total(s.outputs), spendable: plain(s.outputs) }),
  approved: async () => s.approved,
  lockupHeld: async () => total(plain(s.outputs)),
  payoutOutputs: async () => s.payoutOutputs,
  spend: async () =>
    s.spend && {
      preimage: s.spend.preimage,
      covenantRefund: s.spend.refundToUs,
      registeredRefund: s.spend.refundedOffchain && { pkScript: s.spend.refundedOffchain.outputScript },
    },
  fundingOutcome: async () => s.fundingOutcome,
  refundOutcome: async () => s.refundOutcome,
  lockupExpiresAt: () => batchExpiry(s),
}

const contractOf = (s: Situation): ClientLockupContract => ({
  id: SwapId.of('swap-1'),
  outputScript: OutputScript.of('pk'),
  amountSats: AMOUNT,
  // A row adopted before the value was kept locked the amount: only that is ever adopted.
  lockedSats: funded(s) ? (s.lockedSats ?? AMOUNT) : null,
  adopted: funded(s) ? (s.adopted?.map(withTxid) ?? null) : null,
  quotedAt: t(s.createdAt),
  quotedRefundOpensAt: t(s.refundLocktime),
  refundLocktime: s.refundLocktime,
  refundWithoutReceiverDelay: s.rawRefundAloneDelay,
})

const htlcOf = (s: Situation): PayoutHtlc => ({
  id: SwapId.of('swap-1'),
  payoutSats: PAYOUT,
  refundLocktime: t(s.htlcLocktime),
  refundCsvDelay: s.refundCsvDelay === null ? null : d(s.refundCsvDelay),
  minConfirmations: s.confirmations,
  funding: s.funding && withTxid(s.funding),
  isFundingSigned: s.fundingTx !== null,
  fundingStartedAt: Timestamp.ofUnixSecondsOrNull(s.fundStartedAt),
  fundingConfirmedAt: Timestamp.ofUnixSecondsOrNull(s.fundingConfirmedAt),
  isRefundSent: s.refundTxids.length > 0,
  depositRefundOpensAt: t(s.refundLocktime),
  depositBatchExpiresAt: Timestamp.ofUnixSecondsOrNull(batchExpiry(s) ?? null),
})

const TO = new ToOnchainHtlcReader(
  { htlc: async () => htlcOf(s) },
  {
    outputsAt: async () => s.payoutOutputs.map(withTxid),
    spendOf: async () => s.spend,
    fundingOutcome: async () => s.fundingOutcome,
    refundOutcome: async () => {
      const { outcome, txid } = s.refundOutcome
      return { outcome, txid: txid === null ? null : Txid.of(txid) }
    },
  },
  // The planner does not weigh it: the orchestrator does, after the planner chose to fund.
  { boardingExitDelay: async () => BoardingExitDelay.ofSeconds(512) },
)
const FROM = new FromArkadeLockupReader(
  { contract: async () => contractOf(s) },
  {
    available: async () => s.outputs.map(fromToday),
    isClaimKeyCurrent: () => s.keyStillOurs,
    canClaimExpiredBatch: () => s.network === 'regtest',
    refundOpensAt: async () => t(s.refundLocktime),
    unilateralRefundDelay: () => d(rawDelaySeconds(s.rawRefundAloneDelay)),
  },
  {
    maxLockupOutputs: 4,
    maxLockupWait: d(15 * MINUTE),
    isExpiryRequired: false,
    cover: 'plain_outputs_still_there',
    neededUntil: (swap) => TO.depositNeededUntil(swap),
  },
)
const LEGS = { from: FROM, to: TO }

type Old = OnchainSendAction
const reasonOf = (step: Old | OnchainSendStep): string | null => ('reason' in step ? (step.reason ?? null) : null)
const isFill = (old: Old): boolean => ['enter_funding', 'submit_funding', 'publish_recorded'].includes(old.do)

/**
 * Where the new decision differs from today's planner on purpose. Each name is one difference; a row that
 * differs and fits none of them fails the test.
 */
const intended = async (s: Situation, old: Old, ours: OnchainSendStep): Promise<string | null> => {
  const row = rowOf(s)
  const before = swapFromOnchainSendRow(row)
  const why = reasonOf(ours)
  const claimWindow = evaluateOnchainSendFunding({ ...row, refundLocktime: Infinity, now: NOW })
  const tooLittleToClaim = claimWindow.fund
    ? null
    : claimWindow.reason.replace(/refunds at \S+$/, `refunds at ${row.refundLocktime}`)
  const shortfall = lockupShortfall(row, total(plain(s.outputs)))
  const fillOrHeld = isFill(old) || (s.state === 'funded' && old.do === 'wait' && !s.approved)
  const fundingAsked = s.state === 'funded' || s.state === 'funding_onchain'

  if (fundingAsked && why === MODEL_WORDS[ReasonCode.UnilateralRefundTooEarly]) {
    const early = rawDelaySeconds(s.rawRefundAloneDelay) < s.refundLocktime - s.createdAt
    if (early) {
      return 'the client could refund alone before the quoted refund: refused as a Lightning send is'
    }
  }
  if (s.state === 'funded' && reasonOf(old) === OnchainSendFailure.RefundWindowClosing && ours.kind === 'fail') {
    if (why === tooLittleToClaim) {
      return 'both windows closed: named by the HTLC, whose refusal is recorded first'
    }
    if (why === shortfall) {
      return 'short lockup with the refund window closed: named by the lockup'
    }
  }
  if (s.state === 'funded' && old.do === 'wait' && !s.approved && why !== null && why === shortfall) {
    return 'short lockup on a held swap: refused without waiting for the approval'
  }
  if (fundingAsked && fillOrHeld && ours.kind === 'fail') {
    const deadline = (await FROM.payDeadline(before, t(s.refundLocktime), t(NOW))).toUnixSeconds()
    const byBatch = deadline < s.refundLocktime && deadline !== NOW
    if (why === OnchainSendFailure.RefundWindowClosing && deadline === NOW) {
      return 'the lockup is no longer the outputs adopted: nothing is funded against it'
    }
    if ((why === OnchainSendFailure.RefundWindowClosing || why === OnchainSendFailure.LockupEndsTooSoon) && byBatch) {
      return 'the batch of the lockup expires too soon: weighed at funding too, not only at adoption'
    }
    if (
      why === OnchainSendFailure.LockupEndsTooSoon &&
      s.refundLocktime < s.htlcLocktime + (s.refundCsvDelay ?? 0) + 4 * HOUR
    ) {
      return 'the client refund opens under 4h after ours: the order of the timelocks is checked at funding too'
    }
  }
  if (s.state === 'funding_onchain' && isFill(old)) {
    const isLeased = s.fundingTx === null && s.fundStartedAt !== null && NOW < s.fundStartedAt + 10 * MINUTE
    if (ours.kind === 'wait' && old.do === 'submit_funding' && isLeased) {
      return 'a funding another pass may be signing waits out its lease: the orchestrator yields there after the planner'
    }
    if (ours.kind === 'wait' && !s.approved) {
      return 'a held swap is not sent again either'
    }
    const today = onchainFundingRefusal(row, { providerKeyCurrent: s.keyStillOurs, nowSeconds: NOW }) ?? shortfall
    const parked = [today, tooLittleToClaim, shortfall].includes(why)
    if (ours.kind === 'fail' && today !== null && parked) {
      return 'a funding sent again after the gates closed is parked: the orchestrator does that after the planner'
    }
  }
  if (s.state === 'awaiting_claim' && old.do === 'start_refund' && s.spend?.refundToUs) {
    const { txid, confirmed } = s.spend.refundToUs
    if (confirmed && ours.kind === 'record_refund' && ours.txid === txid) {
      return 'a confirmed refund that anyone may send is recorded at once, not a pass later'
    }
    const next = await planOnchainSend({ ...row, state: 'refunding_onchain' }, READS)
    if (!confirmed && JSON.stringify(ours) === JSON.stringify(asStep(next))) {
      return 'an unconfirmed refund that anyone may send, before ours is due: waits as today does one pass later'
    }
  }
  if (s.state === 'refunding_onchain' && !s.refundCsvDelay && NOW < s.htlcLocktime + 90 * MINUTE) {
    if (old.do === 'push_refund' && ours.kind === 'wait') {
      return 'a refund not open yet is not sent: it is not final'
    }
  }
  if (s.state === 'refunding_onchain' && old.do === 'record_claim' && ours.kind === 'record_claim') {
    const sameClaim = ours.preimage === old.preimage && ours.alert?.startsWith('claim race')
    if (sameClaim && s.refundLocktime - NOW < 90 * MINUTE) {
      return 'a late claim found while refunding is warned too'
    }
  }
  if (s.state === 'claiming' && old.do === 'claim_lockup' && why === OnchainSendFailure.ClaimingNoPreimage) {
    if (s.preimageOnRow !== hex.encode(P)) {
      return 'claiming without a preimage fails, as the orchestrator fails it'
    }
  }
  return null
}

const random = (seed: number) => () => (seed = (seed * 1_664_525 + 1_013_904_223) % 4_294_967_296) / 4_294_967_296

const situations = function* (seed: number, count: number): Generator<Situation> {
  const next = random(seed)
  const pick = <T>(of: readonly T[]): T => of[Math.floor(next() * of.length)]!

  for (let i = 0; i < count; i++) {
    const state = pick([...LIVE, ...LIVE, ...LIVE, ...OVER])
    const early = ['quoted', 'funded', 'funding_onchain'].includes(state)
    const confirmations = pick([1, 1, 3, 6])
    const refundCsvDelay = next() < 0.5 ? DELAY : null
    const claimWindow = confirmations * 600 + 90 * MINUTE
    const htlcLocktime = early
      ? NOW + claimWindow + pick([-1, 0, 1, MINUTE, 3 * HOUR, 3 * HOUR, 3 * HOUR, 3 * HOUR])
      : NOW + pick([-20 * HOUR, -90 * MINUTE - 1, -90 * MINUTE, -90 * MINUTE + 1, -MINUTE, 2 * HOUR, 2 * HOUR])
    const refundOpens = htlcLocktime + (refundCsvDelay ?? 0)
    const refundLocktime =
      next() < 0.8
        ? refundOpens + 4 * HOUR + pick([0, 1, 2 * HOUR, 20 * HOUR])
        : pick([NOW + 90 * MINUTE + pick([-1, 0, 1]), refundOpens + 4 * HOUR - 1, NOW + 30 * MINUTE, NOW + 9 * HOUR])
    const neededUntil = refundOpens + 5 * HOUR
    const expiry = () =>
      next() < 0.3 ? { expiresAt: pick([neededUntil - 1, neededUntil, NOW + 80 * MINUTE, NOW + 500 * HOUR]) } : {}

    let outputs: TodaysOutput[]
    let adopted: Adopted[] | null = null
    if (state === 'quoted' || state === 'refused') {
      const inFifths = next() < 0.05
      outputs = Array.from({ length: inFifths ? 5 : pick([0, 1, 1, 1, 2, 5]) }, (_, n) => ({
        txid: `tx${n}`,
        vout: 0,
        value: inFifths ? AMOUNT / 5 : pick([AMOUNT, AMOUNT, AMOUNT, 5_000, 5_030, 1, AMOUNT + 1]),
        ...(!inFifths && next() < 0.05 ? { assets: [{}] } : {}),
        ...expiry(),
      }))
    } else {
      const taken: Adopted[] = (next() < 0.8 ? [AMOUNT] : [5_000, 5_030]).map((value, n) => ({
        txid: `tx${n}`,
        vout: 0,
        value,
        ...expiry(),
      }))
      adopted = next() < 0.9 ? taken : null
      const [first, ...rest] = taken
      outputs =
        next() < 0.75
          ? taken
          : pick<TodaysOutput[]>([
              [],
              rest,
              [{ ...first!, value: first!.value - 1 }, ...rest],
              [{ ...first!, assets: [{}] }, ...rest],
              [...taken, { txid: Txid.of('dust'), vout: 0, value: 330 }],
              [{ ...first!, txid: Txid.of('other') }, ...rest],
            ])
    }

    const sent = !['quoted', 'funded', 'refused'].includes(state)
    const known = sent && (state !== 'funding_onchain' || next() < 0.3)
    const outpointLost = known && state !== 'funding_onchain' && next() < 0.04
    const funding =
      !known || (outpointLost && next() < 0.5) ? null : { txid: Txid.of('fund'), vout: outpointLost ? null : 0 }
    const confirmedOnRecord = refundCsvDelay !== null && funding !== null && !early && next() < 0.5
    const refunding = state === 'refunding_onchain' || state === 'refunded'
    const refundTxids = refunding && next() < 0.6 ? pick([['refund-2'], ['refund-2', 'refund-1']]) : []
    // A refund that anyone may send exists only on an HTLC whose refund is delayed.
    const spends: (HtlcSpend | null)[] = [null, null, null, { preimage: P }, { preimage: P }, { preimage: null }]
    if (refundCsvDelay !== null) {
      spends.push(
        { preimage: null, refundToUs: { txid: Txid.of('cov'), confirmed: true } },
        { preimage: null, refundToUs: { txid: Txid.of('cov'), confirmed: false } },
        { preimage: null, refundToUs: { txid: Txid.of('cov'), confirmed: false } },
        { preimage: new Uint8Array(32).fill(7), refundedOffchain: { outputScript: OutputScript.of('5120ab') } },
      )
    }
    const preimage = hex.encode(P)

    yield {
      state,
      createdAt: NOW - pick([0, MINUTE, 14 * MINUTE, 15 * MINUTE - 1, 15 * MINUTE, 16 * MINUTE, 30 * HOUR]),
      confirmations,
      htlcLocktime,
      refundCsvDelay,
      refundLocktime,
      outputs,
      adopted,
      lockedSats: pick([AMOUNT, AMOUNT, AMOUNT, null]),
      network: pick(['regtest', 'mutinynet', 'bitcoin']),
      keyStillOurs: next() < 0.95,
      approved: next() < 0.9,
      rawRefundAloneDelay: next() < 0.93 ? 4_194_304 - 512 : 512,
      funding,
      fundingTx: state === 'funding_onchain' && next() < 0.5 ? 'signed' : null,
      fundStartedAt: sent ? NOW - pick([0, 20 * MINUTE - 1, 20 * MINUTE, 21 * MINUTE, 5 * HOUR]) : null,
      fundingConfirmedAt: confirmedOnRecord ? NOW - DELAY - 20 * MINUTE + pick([-HOUR, -1, 0, 1, HOUR]) : null,
      fundingOutcome: confirmedOnRecord ? 'confirmed' : pick(['unknown', 'mempool', 'mempool', 'confirmed']),
      payoutOutputs: pick([
        [],
        [],
        [{ txid: Txid.of('dust'), vout: 0, valueSats: 330 }],
        [{ txid: Txid.of('found'), vout: 1, valueSats: PAYOUT }],
        [
          { txid: Txid.of('dust'), vout: 0, valueSats: 330 },
          { txid: Txid.of('found'), vout: 1, valueSats: PAYOUT },
        ],
      ]),
      spend: funding === null || funding.vout === null ? null : pick(spends),
      refundTxids,
      refundOutcome: pick([
        { outcome: 'unknown', txid: null },
        { outcome: 'mempool', txid: Txid.of('refund-2') },
        { outcome: 'confirmed', txid: pick(refundTxids.length > 0 ? refundTxids : ['refund-2']) },
      ] as const),
      preimageOnRow: ['claiming', 'claimed'].includes(state)
        ? next() < 0.93
          ? preimage
          : pick([null, 'ab'.repeat(32)])
        : next() < 0.05
          ? preimage
          : null,
    }
  }
}

const REGISTER = readFileSync(new URL('../../../packages/solver-next/DIFFERENCES.md', import.meta.url), 'utf8')

describe('the onchain send decision', () => {
  it('is the one production makes today, on 12,000 random rows read from the table', async () => {
    const said = new Set<string>()
    const reached = new Set<string>()
    const refusals = new Set<string>()
    const alerts = new Set<string>()
    const onPurpose: Record<string, number> = {}
    let rows = 0

    for (s of situations(20261222, 12_000)) {
      rows += 1
      const row = rowOf(s)
      const today = await planOnchainSend(row, READS)
      const old = collapseWays(today)
      const before = swapFromOnchainSendRow(row)
      const gates = { isApproved: async () => s.approved, takeDeposit: async () => true }
      const ours = onchainSendStep(
        before,
        await new RouteLegs(ONCHAIN_SEND, LEGS, gates).decide(before, t(NOW)),
        t(NOW),
      )

      said.add(today.do)
      reached.add(`${s.state}:${ours.kind}`)
      if (ours.kind === 'fail') {
        refusals.add(String(ours.reason).replace(/\d+/g, 'N'))
      }
      if (ours.alert !== undefined) {
        alerts.add(ours.alert.replace(/-?\d+/g, 'N'))
      }

      const same = JSON.stringify(ours) === JSON.stringify({ ...old })
      if (same) {
        continue
      }
      const why = await intended(s, today, ours)
      if (why === null) {
        throw new Error(`differs on ${JSON.stringify(s)}: today ${JSON.stringify(today)}, ours ${JSON.stringify(ours)}`)
      }
      onPurpose[why] = (onPurpose[why] ?? 0) + 1
    }

    expect(rows).toBe(12_000)
    expect([...said].sort()).toMatchInlineSnapshot(`
      [
        "adopt_funding",
        "adopt_lockup",
        "bump_refund",
        "claim_lockup",
        "enter_funding",
        "fail",
        "publish_recorded",
        "push_refund",
        "record_claim",
        "record_fill_confirmed",
        "record_funded",
        "record_refund",
        "replace_covenant_refund",
        "start_refund",
        "submit_funding",
        "wait",
      ]
    `)
    expect([...reached].sort()).toMatchInlineSnapshot(`
      [
        "awaiting_claim:fail",
        "awaiting_claim:record_claim",
        "awaiting_claim:record_fill_confirmed",
        "awaiting_claim:record_refund",
        "awaiting_claim:refund",
        "awaiting_claim:wait",
        "claimed:wait",
        "claiming:claim_lockup",
        "claiming:fail",
        "funded:fail",
        "funded:fill",
        "funded:wait",
        "funding_onchain:adopt_funding",
        "funding_onchain:fail",
        "funding_onchain:fill",
        "funding_onchain:record_funded",
        "funding_onchain:wait",
        "quoted:adopt_lockup",
        "quoted:fail",
        "quoted:wait",
        "refunded:wait",
        "refunding_onchain:fail",
        "refunding_onchain:record_claim",
        "refunding_onchain:record_fill_confirmed",
        "refunding_onchain:record_refund",
        "refunding_onchain:refund",
        "refunding_onchain:wait",
        "refused:wait",
        "stuck:wait",
      ]
    `)
    expect([...refusals].sort()).toMatchInlineSnapshot(`
      [
        "awaiting_claim state with no funding txid/vout",
        "claiming state with no preimage",
        "lockup expires at N, before N — the last moment a claim answering this swap could still need it",
        "lockup funded in N outputs, over N",
        "lockup funded on an asset vtxo a claim cannot spend: N held, N spendable",
        "lockup holds N of N sats at funding: unrolled, swept or spent",
        "lockup timeout",
        "lockup timeout with partial N sats",
        "onchain HTLC refunded through a batch registration: the refund is an offchain VTXO at Nab, which a human must recover before its batch expires",
        "onchain HTLC spent by something other than a matching claim",
        "overfunded lockup: N > N sats",
        "provider key rotated since quote; refusing to fund an unclaimable lockup",
        "refunding_onchain state with no funding txid/vout",
        "refused to fund: Ns to htlc_locktime N is inside the Ns a N-confirmation claim needs — the client's arkade lockup is untouched and refunds at N",
        "refused to fund: refund window closing",
        "refused to fund: the lockup ends too soon after the HTLC refund opens",
        "refused to proceed: client solo refund opens before the quoted refund",
      ]
    `)
    expect([...alerts].sort()).toMatchInlineSnapshot(`
      [
        "claim race: Ns left to claim the arkade lockup, under the Ns budget (refund_locktime N, htlc_locktime N) — claiming anyway",
        "funding fund unconfirmed Ns after broadcast — bump or CPFP before N (the client reclaims the Arkade lockup at refund_locktime N, so a confirm our refund cannot follow in time pays both sides); htlc_locktime N",
        "funding fund unconfirmed Ns after broadcast — bump or CPFP before N, so our refund can confirm ahead of the client reclaiming the Arkade lockup at refund_locktime N; after N it cannot even open in time",
        "funding fund unconfirmed Ns after broadcast, past N: once it confirms, our refund opens only after the client can reclaim the Arkade lockup at refund_locktime N, so a client claim after that is paid twice",
      ]
    `)
    for (const name of Object.keys(onPurpose)) {
      expect(REGISTER).toContain(`| ${name} `)
    }
    expect(onPurpose).toMatchInlineSnapshot(`
      {
        "a confirmed refund that anyone may send is recorded at once, not a pass later": 59,
        "a funding another pass may be signing waits out its lease: the orchestrator yields there after the planner": 72,
        "a funding sent again after the gates closed is parked: the orchestrator does that after the planner": 361,
        "a held swap is not sent again either": 29,
        "a late claim found while refunding is warned too": 41,
        "a refund not open yet is not sent: it is not final": 122,
        "an unconfirmed refund that anyone may send, before ours is due: waits as today does one pass later": 101,
        "both windows closed: named by the HTLC, whose refusal is recorded first": 34,
        "claiming without a preimage fails, as the orchestrator fails it": 105,
        "short lockup on a held swap: refused without waiting for the approval": 16,
        "short lockup with the refund window closed: named by the lockup": 17,
        "the batch of the lockup expires too soon: weighed at funding too, not only at adoption": 67,
        "the client could refund alone before the quoted refund: refused as a Lightning send is": 156,
        "the client refund opens under 4h after ours: the order of the timelocks is checked at funding too": 124,
        "the lockup is no longer the outputs adopted: nothing is funded against it": 54,
      }
    `)
  }, 120_000)

  it('refuses a lockup another swap already took, in the words production uses', async () => {
    const [any] = situations(20261222, 1)
    s = { ...any!, state: 'funded', keyStillOurs: true, approved: true, rawRefundAloneDelay: 4_194_304 - 512 }
    s.htlcLocktime = NOW + 5 * HOUR
    s.refundLocktime = s.htlcLocktime + (s.refundCsvDelay ?? 0) + 4 * HOUR
    s.adopted = [{ txid: Txid.of('tx0'), vout: 0, value: AMOUNT }]
    s.outputs = s.adopted
    const before = swapFromOnchainSendRow(rowOf(s))
    expect(await planOnchainSend(rowOf(s), READS)).toEqual({ do: 'enter_funding' })
    const gates = { isApproved: async () => true, takeDeposit: async () => false }
    const decision = await new RouteLegs(ONCHAIN_SEND, LEGS, gates).decide(before, t(NOW))
    expect(onchainSendStep(before, decision, t(NOW))).toEqual({ kind: 'fail', reason: COLLATERAL_ALREADY_ASSIGNED })
  })
})
