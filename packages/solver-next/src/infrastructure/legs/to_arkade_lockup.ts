import { hex } from '@scure/base'
import type { ValueOf } from '../../domain/shared/brand.js'
import { causeOf, ClaimRevealedWrongPreimage, NoOutpointToRefund, NotAnOutpoint } from '../../domain/shared/error.js'
import { FillWithoutOutpoint } from '../../domain/swap/error.js'
import { Reason, ReasonCode } from '../../domain/shared/reason.js'
import { Duration, Timestamp } from '../../domain/shared/time.js'
import { Txid } from '../../domain/shared/txid.js'
import { Preimage } from '../../domain/swap/hashlock.js'
import { FactKind, LegState, Reference, Observation } from '../../domain/swap/leg.js'
import type { Swap } from '../../domain/swap/swap.js'
import type { ArkadeLockups, LockupContracts, LockupOutpoint, FundedOutput, Outpoint } from '../../ports/arkade.js'
import { Fill, Transfer, type ToLeg } from '../../ports/leg.js'

/** How long a lockup may read as gone before that is believed: its claim is readable a little after the spend. */
const CLAIM_LOOKUP_GRACE = Duration.minutes(2) // today's value; not derived

/** How long a refund may keep failing before a person is asked: the operator may be holding it back. */
const MAX_REFUND_FAILING = Duration.hours(6) // today's value; not derived

export const LockupStatus = {
  NotFunded: 'not_funded',
  Funded: 'funded',
  Claimed: 'claimed',
  /** A unilateral exit took it onto Bitcoin. It is gone from Arkade and still ours to refund there. */
  Unrolled: 'unrolled',
  Refunded: 'refunded',
  /** Spent, with no claim readable and no refund of ours. Read lag, or something we cannot explain yet. */
  Gone: 'gone',
} as const

export type LockupStatus = ValueOf<typeof LockupStatus>

export interface Lockup {
  readonly status: LockupStatus
  readonly outpoint: Reference | null
  readonly preimage: Preimage | null
  readonly refundTx: Reference | null
}

interface RefundTimes {
  readonly isRefundOpen: boolean
  readonly refundOpensAt: Timestamp
  readonly unilateralRefundDelay: Duration
}

const same =
  (wanted: Outpoint) =>
  (output: Outpoint): boolean =>
    output.txid === wanted.txid && output.vout === wanted.vout

const referenceOf = (outpoint: Outpoint): Reference => Reference.of(`${outpoint.txid}:${outpoint.vout}`)

const OUTPOINT = /^([^:]+):(0|[1-9]\d*)$/

const outpointOf = (reference: string | null): Outpoint | null => {
  if (reference === null || !reference.includes(':')) {
    return null
  }
  const [, txid, vout] = OUTPOINT.exec(reference) ?? []
  if (txid === undefined) {
    throw new NotAnOutpoint(reference)
  }
  return { txid: Txid.of(txid), vout: Number(vout) }
}

// The address is public, so anyone can pay dust to it. A spent output still counts: a claimed fill must be found.
const adoptFunding = (history: readonly LockupOutpoint[], payoutSats: number): LockupOutpoint | null => {
  const isPayout = history.filter((output) => output.value === payoutSats)
  return isPayout.find((output) => !output.spent) ?? isPayout[0] ?? null
}

const isFillRecordedOn = ({ to }: Swap): boolean => to.state !== LegState.Pending && to.state !== LegState.Locking

const NOT_FUNDED: Lockup = { status: LockupStatus.NotFunded, outpoint: null, preimage: null, refundTx: null }

export class ToArkadeLockup implements ToLeg {
  constructor(
    private readonly contracts: LockupContracts,
    private readonly arkade: ArkadeLockups,
    private readonly settings: { readonly isUnilateralRefundIgnored: boolean } = { isUnilateralRefundIgnored: false },
  ) {}

  async observe(swap: Swap, now: Timestamp): Promise<Observation> {
    const isFillRecorded = isFillRecordedOn(swap)
    if (isFillRecorded && !this.hasRecordedOutpoint(swap)) {
      const isRefunding = swap.isRefunding
      return Observation.unusable(Reason.noFundedOutpoint({ isRefunding }))
    }
    const lockup = await this.read(swap)
    if (lockup.outpoint === null) {
      return this.observeUnfunded(swap)
    }
    // A fill found before it was recorded is taken on first. What became of it is read on the next pass.
    if (!isFillRecorded) {
      return Observation.locked({ reference: lockup.outpoint })
    }
    if (lockup.preimage !== null) {
      return Observation.claimed({ preimage: lockup.preimage })
    }
    return this.observeUnclaimed(swap, lockup, now)
  }

  private async observeUnfunded(swap: Swap): Promise<Observation> {
    const { refundOpensAt, unilateralRefundDelay } = await this.refundTimes(swap)
    const unilateralRefundAfter = this.settings.isUnilateralRefundIgnored ? null : unilateralRefundDelay
    return Observation.pending({ refundOpensAt, unilateralRefundAfter })
  }

  private async observeUnclaimed(swap: Swap, lockup: Lockup, now: Timestamp): Promise<Observation> {
    const isRefunding = swap.isRefunding
    const canRefund = lockup.status === LockupStatus.Funded || lockup.status === LockupStatus.Unrolled
    if (!isRefunding || canRefund) {
      const { isRefundOpen, refundOpensAt } = await this.refundTimes(swap)
      // A refund begun is carried on: the operator already let it start.
      const isOpen = isRefundOpen || isRefunding
      return isOpen ? Observation.refundable({ refundOpensAt }) : Observation.locked({ refundOpensAt })
    }
    if (lockup.status === LockupStatus.Refunded) {
      return Observation.refunded(lockup.refundTx ?? undefined)
    }
    return this.observeGone(swap, now)
  }

  // Giving up stops the read that could still recover the swap, so it waits while the hold can still be settled.
  private observeGone({ from, to }: Swap, now: Timestamp): Observation {
    const isHoldOpen = from.refundOpensAt !== null && now.isBefore(from.refundOpensAt)
    const isWithinGrace = now.isBefore(to.since.plus(CLAIM_LOOKUP_GRACE))
    return isWithinGrace || isHoldOpen
      ? Observation.unknown()
      : Observation.unusable(Reason.of(ReasonCode.FundedOutputGone))
  }

  private async refundTimes(swap: Swap): Promise<RefundTimes> {
    const contract = await this.contracts.contract(swap.id)
    return {
      isRefundOpen: await this.arkade.isRefundOpen(contract),
      refundOpensAt: await this.arkade.refundOpensAt(contract),
      unilateralRefundDelay: this.arkade.unilateralRefundDelay(contract),
    }
  }

  /** `not_funded` alone does not make a fill safe: fill only a leg that is still `pending`. */
  async read(swap: Swap): Promise<Lockup> {
    const { arkade } = this
    const contract = await this.contracts.contract(swap.id)
    const fundTxid = swap.to.fact(FactKind.Funding)
    const recorded = this.recordedOutpoint(swap)

    // One read while the fill waits for the client. Once our refund is open, a claim is looked for first.
    let spendable: readonly FundedOutput[] | null = null
    if (swap.to.state === LegState.Locked && recorded !== null) {
      spendable = await arkade.spendable(contract)
      const assumeRefundOpen = (): boolean => true
      const isRefundOpen = await arkade.isRefundOpen(contract).catch(assumeRefundOpen)
      if (spendable.some(same(recorded)) && !isRefundOpen) {
        return lockupAt(LockupStatus.Funded, recorded)
      }
    }

    const history = await arkade.history(contract)
    const ours =
      recorded ??
      history.find((output) => Reference.of(output.txid) === fundTxid) ??
      adoptFunding(history, contract.payoutSats)
    if (ours === null) {
      return NOT_FUNDED
    }

    const seen = history.find(same(ours)) ?? null
    if (recorded === null && seen?.spent === false) {
      return lockupAt(LockupStatus.Funded, ours)
    }

    // A fill sent twice has siblings, and a claim of any of them reveals the preimage.
    const isHistoryLagging = seen === null
    const claimable = isHistoryLagging ? [...history, ours] : history
    const preimage = this.verifiedPreimage(swap, await arkade.claimPreimage(contract, claimable))
    if (preimage !== null) {
      return lockupAt(LockupStatus.Claimed, ours, { preimage })
    }

    // Before the spendable read, which shows an unrolled lockup as empty.
    const isUnrolled = history.some((output) => same(ours)(output) && output.unrolled === true)
    if (isUnrolled && arkade.canRefundUnrolled) {
      return lockupAt(LockupStatus.Unrolled, ours)
    }

    // The history is final about a spent output. About an unspent one only the spendable read is:
    // an output in an expired batch is neither spent nor spendable.
    if (seen?.spent !== true) {
      const spendableNow = spendable ?? (await arkade.spendable(contract))
      if (spendableNow.some(same(ours))) {
        return lockupAt(LockupStatus.Funded, ours)
      }
      if (seen !== null) {
        return lockupAt(LockupStatus.Gone, ours)
      }
    }

    // A refund id on record is no proof: a refund made by hand may have swept only dust while the client's claim
    // took ours. Only the wallet can prove a refund, by rebuilding the spend through the refund leaf.
    const provenRefund = swap.isRefunding ? await arkade.finalizePendingRefund(contract) : null
    return provenRefund === null
      ? lockupAt(LockupStatus.Gone, ours)
      : lockupAt(LockupStatus.Refunded, ours, { refundTx: Reference.of(provenRefund) })
  }

  // The address is public: a payout found there may be a stranger's, and the client can claim it all the same.
  async hasUnrecordedFill(swap: Swap): Promise<boolean> {
    if (swap.to.fact(FactKind.Funding) !== null) {
      return false
    }
    const contract = await this.contracts.contract(swap.id)
    return adoptFunding(await this.arkade.history(contract), contract.payoutSats) !== null
  }

  // The wallet may only be short for now, so a funding that was not submitted is left for a later pass.
  async fill(swap: Swap): Promise<Fill> {
    const txid = await this.arkade.fund(await this.contracts.contract(swap.id))
    if (txid === null) {
      return Fill.deferred(`swap ${swap.id}: the lockup was not funded`)
    }
    return Fill.sent(Reference.of(txid))
  }

  // Our output still being spendable is what says no claim took it.
  async refund(swap: Swap, now: Timestamp): Promise<Transfer> {
    const ours = this.recordedOutpoint(swap)
    if (ours === null) {
      throw new NoOutpointToRefund(swap.id)
    }
    const contract = await this.contracts.contract(swap.id)
    // A refund of dust alone would return a transaction id that nothing could tell from a refund of the fill.
    const outputs = await this.arkade.spendable(contract)
    if (!outputs.some(same(ours))) {
      // Its refund is a spend on Bitcoin, which this leg does not make: a person does.
      const { status } = await this.read(swap)
      if (status === LockupStatus.Unrolled) {
        return Transfer.blocked(Reason.lockupUnrolled([`${ours.txid}:${ours.vout}`]))
      }
      return Transfer.notSent('our output is not spendable')
    }
    try {
      const { txid, spent } = await this.arkade.refund(contract, outputs)
      const reference = Reference.of(txid)
      return spent.some(same(ours)) ? Transfer.final(reference) : Transfer.partial(reference)
    } catch (error) {
      if (now.isBefore(swap.to.since.plus(MAX_REFUND_FAILING))) {
        throw error
      }
      return Transfer.blocked(Reason.refundFailing(causeOf(error)))
    }
  }

  private hasRecordedOutpoint(swap: Swap): boolean {
    return OUTPOINT.test(swap.to.fact(FactKind.Funding) ?? '')
  }

  private recordedOutpoint(swap: Swap): Outpoint | null {
    const recorded = outpointOf(swap.to.fact(FactKind.Funding))
    if (recorded === null && isFillRecordedOn(swap)) {
      throw new FillWithoutOutpoint(swap.id, swap.to.state)
    }
    return recorded
  }

  private verifiedPreimage(swap: Swap, revealed: Uint8Array | null): Preimage | null {
    if (revealed === null) {
      return null
    }
    const isOpening = revealed.length === 32 && Preimage.opens(Preimage.of(hex.encode(revealed)), swap.hashlock)
    if (!isOpening) {
      throw new ClaimRevealedWrongPreimage(swap.id)
    }
    return Preimage.of(hex.encode(revealed))
  }
}

const lockupAt = (
  status: LockupStatus,
  ours: Outpoint,
  extra: { readonly preimage?: Preimage; readonly refundTx?: Reference } = {},
): Lockup => ({
  status,
  outpoint: referenceOf(ours),
  preimage: extra.preimage ?? null,
  refundTx: extra.refundTx ?? null,
})
