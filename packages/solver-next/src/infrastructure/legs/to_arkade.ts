import { hex } from '@scure/base'
import type { ValueOf } from '../../domain/shared/brand.js'
import { RuleViolated } from '../../domain/shared/error.js'
import { Duration, Timestamp } from '../../domain/shared/time.js'
import { Preimage } from '../../domain/swap/hashlock.js'
import { FactKind, LegState, Reference, Observation } from '../../domain/swap/leg.js'
import type { Swap } from '../../domain/swap/swap.js'
import type {
  ArkadeLockups,
  LockupContract,
  LockupContracts,
  LockupOutpoint,
  FundedOutput,
  Outpoint,
} from '../../ports/arkade.js'
import type { ToLeg } from '../../ports/leg.js'

/** How long a lockup may read as gone before that is believed: its claim is readable a little after the spend. */
export const CLAIM_LOOKUP_GRACE = Duration.minutes(2) // today's value; not derived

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
    throw new RuleViolated(`not an outpoint: ${reference}`)
  }
  return { txid, vout: Number(vout) }
}

// The address is public, so anyone can pay dust to it. A spent output still counts: a claimed fill must be found.
const adoptFunding = (history: readonly LockupOutpoint[], payoutSats: number): LockupOutpoint | null => {
  const isPayout = history.filter((output) => output.value === payoutSats)
  return isPayout.find((output) => !output.spent) ?? isPayout[0] ?? null
}

const fundingIn = (
  history: readonly LockupOutpoint[],
  fundTxid: string | null,
  payoutSats: number,
): LockupOutpoint | null => history.find((output) => output.txid === fundTxid) ?? adoptFunding(history, payoutSats)

const isFillRecordedOn = ({ to }: Swap): boolean => to.state !== LegState.Pending && to.state !== LegState.Locking

const NOT_FUNDED: Lockup = { status: LockupStatus.NotFunded, outpoint: null, preimage: null, refundTx: null }

/** What the reads so far say about the lockup we funded. */
interface LockupTrail {
  readonly contract: LockupContract
  readonly history: readonly LockupOutpoint[]
  readonly ours: Outpoint
  readonly seen: LockupOutpoint | null
  readonly spendable: readonly FundedOutput[] | null
}

export class ToArkade implements ToLeg {
  constructor(
    private readonly contracts: LockupContracts,
    private readonly arkade: ArkadeLockups,
    private readonly settings: { readonly isUnilateralRefundIgnored: boolean } = { isUnilateralRefundIgnored: false },
  ) {}

  async observe(swap: Swap, now: Timestamp): Promise<Observation> {
    const isFillRecorded = isFillRecordedOn(swap)
    if (isFillRecorded && !this.hasRecordedOutpoint(swap)) {
      const state = swap.to.state === LegState.Refunding ? 'refunding' : 'funded'
      return Observation.unusable(`${state} state with no funded outpoint recorded`)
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
    const isRefunding = swap.to.state === LegState.Refunding
    const canRefund = lockup.status === LockupStatus.Funded || lockup.status === LockupStatus.Unrolled
    if (!isRefunding || canRefund) {
      const { isRefundOpen, refundOpensAt } = await this.refundTimes(swap)
      // A refund begun is carried on: the server already let it start.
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
      : Observation.unusable('funded output gone during refunding with no matching claim found; needs review')
  }

  private async refundTimes(swap: Swap): Promise<RefundTimes> {
    const contract = await this.contracts.contract(swap.id)
    return {
      isRefundOpen: await this.arkade.isRefundOpen(contract),
      refundOpensAt: Timestamp.ofUnixSeconds(await this.arkade.refundOpensAt(contract)),
      unilateralRefundDelay: Duration.seconds(this.arkade.unilateralRefundDelay(contract)),
    }
  }

  /** `not_funded` alone does not make a fill safe: fill only a leg that is still `pending`. */
  async read(swap: Swap): Promise<Lockup> {
    const contract = await this.contracts.contract(swap.id)
    const recorded = this.recordedOutpoint(swap)
    const spendable = await this.spendableWhileLocked(swap, contract, recorded)
    if (spendable !== null && recorded !== null && (await this.isStillClientsToClaim(contract, spendable, recorded))) {
      return lockupAt(LockupStatus.Funded, recorded)
    }
    const history = await this.arkade.history(contract)
    const ours = recorded ?? fundingIn(history, swap.to.fact(FactKind.Funding), contract.payoutSats)
    if (ours === null) {
      return NOT_FUNDED
    }
    const seen = history.find(same(ours)) ?? null
    if (recorded === null && seen?.spent === false) {
      return lockupAt(LockupStatus.Funded, ours)
    }
    return this.readAfterFunding(swap, { contract, history, ours, seen, spendable })
  }

  // One read while the fill waits for the client. Once our refund is open, a claim is looked for first.
  private async spendableWhileLocked(
    swap: Swap,
    contract: LockupContract,
    recorded: Outpoint | null,
  ): Promise<readonly FundedOutput[] | null> {
    const isWaitingForClient = swap.to.state === LegState.Locked && recorded !== null
    return isWaitingForClient ? this.arkade.spendable(contract) : null
  }

  private async isStillClientsToClaim(
    contract: LockupContract,
    spendable: readonly FundedOutput[],
    recorded: Outpoint,
  ): Promise<boolean> {
    const assumeRefundOpen = (): boolean => true
    const isRefundOpen = await this.arkade.isRefundOpen(contract).catch(assumeRefundOpen)
    return spendable.some(same(recorded)) && !isRefundOpen
  }

  private async readAfterFunding(swap: Swap, trail: LockupTrail): Promise<Lockup> {
    const { ours } = trail
    const preimage = await this.claimedPreimage(swap, trail)
    if (preimage !== null) {
      return lockupAt(LockupStatus.Claimed, ours, { preimage })
    }
    // Before the spendable read, which shows an unrolled lockup as empty.
    const isUnrolled = trail.history.some((output) => same(ours)(output) && output.unrolled === true)
    if (isUnrolled && this.arkade.canRefundUnrolled) {
      return lockupAt(LockupStatus.Unrolled, ours)
    }
    return (await this.readUnspent(trail)) ?? this.readRefund(swap, trail)
  }

  // A fill sent twice has siblings, and a claim of any of them reveals the preimage.
  private async claimedPreimage(swap: Swap, { contract, history, ours, seen }: LockupTrail): Promise<Preimage | null> {
    const isHistoryLagging = seen === null
    const claimable = isHistoryLagging ? [...history, ours] : history
    return this.verifiedPreimage(swap, await this.arkade.claimPreimage(contract, claimable))
  }

  // The history is final about a spent output. About an unspent one only the spendable read is:
  // an output in an expired batch is neither spent nor spendable.
  private async readUnspent({ contract, ours, seen, spendable }: LockupTrail): Promise<Lockup | null> {
    if (seen?.spent === true) {
      return null
    }
    const spendableNow = spendable ?? (await this.arkade.spendable(contract))
    if (spendableNow.some(same(ours))) {
      return lockupAt(LockupStatus.Funded, ours)
    }
    return seen === null ? null : lockupAt(LockupStatus.Gone, ours)
  }

  // A refund id on record is no proof: a refund made by hand may have swept only dust while the client's claim
  // took ours. Only the wallet can prove a refund, by rebuilding the spend through the refund leaf.
  private async readRefund(swap: Swap, { contract, ours }: LockupTrail): Promise<Lockup> {
    const isRefunding = swap.to.state === LegState.Refunding
    const provenRefund = isRefunding ? ((await this.arkade.finalizePendingRefund?.(contract)) ?? null) : null
    return provenRefund === null
      ? lockupAt(LockupStatus.Gone, ours)
      : lockupAt(LockupStatus.Refunded, ours, { refundTx: Reference.of(provenRefund) })
  }

  async fill(swap: Swap): Promise<Reference | null> {
    const txid = await this.arkade.fund(await this.contracts.contract(swap.id))
    return txid === null ? null : Reference.of(txid)
  }

  // Call it only after `read` answered `funded` for a leg already `refunding`: that read looked for a claim.
  async refund(swap: Swap): Promise<Reference | null> {
    const ours = this.recordedOutpoint(swap)
    if (ours === null) {
      throw new RuleViolated(`swap ${swap.id}: no funded outpoint recorded to refund`)
    }
    const contract = await this.contracts.contract(swap.id)
    // A refund of dust alone would return a transaction id that nothing could tell from a refund of the fill.
    const outputs = await this.arkade.spendable(contract)
    if (!outputs.some(same(ours))) {
      return null
    }
    return Reference.of(await this.arkade.refund(contract, outputs))
  }

  private hasRecordedOutpoint(swap: Swap): boolean {
    return OUTPOINT.test(swap.to.fact(FactKind.Funding) ?? '')
  }

  private recordedOutpoint(swap: Swap): Outpoint | null {
    const recorded = outpointOf(swap.to.fact(FactKind.Funding))
    if (recorded === null && isFillRecordedOn(swap)) {
      throw new RuleViolated(`swap ${swap.id}: to leg is ${swap.to.state} with no funded outpoint recorded`)
    }
    return recorded
  }

  private verifiedPreimage(swap: Swap, revealed: Uint8Array | null): Preimage | null {
    if (revealed === null) {
      return null
    }
    const isOpening = revealed.length === 32 && Preimage.opens(Preimage.of(hex.encode(revealed)), swap.hashlock)
    if (!isOpening) {
      throw new RuleViolated(`swap ${swap.id}: a claim revealed a preimage that does not open the hashlock`)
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
