import { hex } from '@scure/base'
import type { ValueOf } from '../../domain/shared/brand.js'
import { RuleViolated } from '../../domain/shared/error.js'
import { Duration, Timestamp } from '../../domain/shared/time.js'
import { Preimage } from '../../domain/swap/hashlock.js'
import { FactKind, LegState, Reference, ObservedState, type Observation } from '../../domain/swap/leg.js'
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
export const EMPTY_LOCKUP_GRACE = Duration.minutes(2)
export const RECEIVE_LOCKUP_GONE = 'funded output gone during refunding with no matching claim found; needs review'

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
  readonly refundOpen: boolean
  readonly refundOpensAt: Timestamp
  readonly secondsToRefundAlone: Duration
}

const same =
  (wanted: Outpoint) =>
  (output: Outpoint): boolean =>
    output.txid === wanted.txid && output.vout === wanted.vout

const referenceOf = (outpoint: Outpoint): Reference => Reference.of(`${outpoint.txid}:${outpoint.vout}`)

const OUTPOINT = /^([^:]+):(0|[1-9]\d*)$/

const outpointOf = (reference: string | null): Outpoint | null => {
  if (reference === null || !reference.includes(':')) return null
  const [, txid, vout] = OUTPOINT.exec(reference) ?? []
  if (txid === undefined) throw new RuleViolated(`not an outpoint: ${reference}`)
  return { txid, vout: Number(vout) }
}

// The address is public, so anyone can pay dust to it. A spent output still counts: a claimed fill must be found.
const adoptFunding = (history: readonly LockupOutpoint[], payoutSats: number): LockupOutpoint | null => {
  const ofExactlyThePayout = history.filter((output) => output.value === payoutSats)
  return ofExactlyThePayout.find((output) => !output.spent) ?? ofExactlyThePayout[0] ?? null
}

export class ToArkade implements ToLeg {
  constructor(
    private readonly contracts: LockupContracts,
    private readonly arkade: ArkadeLockups,
    private readonly settings: { readonly acceptsNoRefundAlone: boolean } = { acceptsNoRefundAlone: false },
  ) {}

  async observe(swap: Swap, now: Timestamp): Promise<Observation> {
    const { from, to } = swap
    const fillOnRecord = to.state !== LegState.Pending && to.state !== LegState.Locking
    if (fillOnRecord && !this.hasOutpointOnRecord(swap)) {
      const state = to.state === LegState.Refunding ? 'refunding' : 'funded'
      return { state: ObservedState.Unusable, reason: `${state} state with no funded outpoint recorded` }
    }
    const lockup = await this.read(swap)
    if (lockup.outpoint === null) {
      const { refundOpensAt, secondsToRefundAlone } = await this.refundTimes(swap)
      const refundAloneAfter = this.settings.acceptsNoRefundAlone ? undefined : secondsToRefundAlone
      return { state: ObservedState.Pending, refundOpensAt, refundAloneAfter }
    }
    // A fill found before it was recorded is taken on first. What became of it is read on the next pass.
    if (!fillOnRecord) return { state: ObservedState.Locked, reference: lockup.outpoint }
    if (lockup.preimage !== null) return { state: ObservedState.Claimed, preimage: lockup.preimage }
    const weStartedARefund = to.state === LegState.Refunding
    const stillOursToRefund = lockup.status === LockupStatus.Funded || lockup.status === LockupStatus.Unrolled
    if (!weStartedARefund || stillOursToRefund) {
      const { refundOpen, refundOpensAt } = await this.refundTimes(swap)
      // A refund begun is carried on: the server already let it start.
      const open = refundOpen || weStartedARefund
      return { state: open ? ObservedState.Refundable : ObservedState.Locked, refundOpensAt }
    }
    if (lockup.status === LockupStatus.Refunded) return { state: ObservedState.Refunded, reference: lockup.refundTx! }
    // Giving up stops the read that could still recover the swap, so it waits while the hold can still be settled.
    const holdStillOpen = from.refundOpensAt !== null && now.isBefore(from.refundOpensAt)
    const claimMayNotBeReadableYet = now.since(to.since).isShorterThan(EMPTY_LOCKUP_GRACE)
    return claimMayNotBeReadableYet || holdStillOpen
      ? { state: ObservedState.Unknown }
      : { state: ObservedState.Unusable, reason: RECEIVE_LOCKUP_GONE }
  }

  private async refundTimes(swap: Swap): Promise<RefundTimes> {
    const contract = await this.contracts.contract(swap.id)
    return {
      refundOpen: await this.arkade.refundOpen(contract),
      refundOpensAt: Timestamp.ofUnixSeconds(await this.arkade.refundOpensAt(contract)),
      secondsToRefundAlone: Duration.unchecked(this.arkade.secondsToRefundAlone(contract)),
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
      const takenAsOpenSoTheFullReadDecides = (): boolean => true
      const refundOpen = await arkade.refundOpen(contract).catch(takenAsOpenSoTheFullReadDecides)
      if (spendable.some(same(recorded)) && !refundOpen) return lockupAt(LockupStatus.Funded, recorded)
    }

    const history = await arkade.history(contract)
    const ours =
      recorded ?? history.find((output) => output.txid === fundTxid) ?? adoptFunding(history, contract.payoutSats)
    if (ours === null) return { status: LockupStatus.NotFunded, outpoint: null, preimage: null, refundTx: null }
    const seen = history.find(same(ours)) ?? null
    if (recorded === null && seen?.spent === false) return lockupAt(LockupStatus.Funded, ours)

    // A fill sent twice has siblings, and a claim of any of them reveals the preimage.
    const historyLagsBehindOurs = seen === null
    const everyOutputAClaimCouldSpend = historyLagsBehindOurs ? [...history, ours] : history
    const preimage = this.thatOpensOrThrow(swap, await arkade.claimPreimage(contract, everyOutputAClaimCouldSpend))
    if (preimage !== null) return lockupAt(LockupStatus.Claimed, ours, { preimage })

    // Before the spendable read, which shows an unrolled lockup as empty.
    const unrolled = history.some((output) => same(ours)(output) && output.unrolled === true)
    if (unrolled && arkade.canRefundUnrolled) return lockupAt(LockupStatus.Unrolled, ours)
    // The history is final about a spent output. About an unspent one only the spendable read is:
    // an output in an expired batch is neither spent nor spendable.
    if (seen?.spent !== true) {
      const spendableNow = spendable ?? (await arkade.spendable(contract))
      if (spendableNow.some(same(ours))) return lockupAt(LockupStatus.Funded, ours)
      if (seen !== null) return lockupAt(LockupStatus.Gone, ours)
    }

    // A refund id on record is no proof: a refund made by hand may have swept only dust while the client's claim
    // took ours. Only the wallet can prove a refund, by rebuilding the spend through the refund leaf.
    const refundTheWalletProves =
      swap.to.state === LegState.Refunding ? ((await arkade.finalizePendingRefund?.(contract)) ?? null) : null
    return refundTheWalletProves === null
      ? lockupAt(LockupStatus.Gone, ours)
      : lockupAt(LockupStatus.Refunded, ours, { refundTx: Reference.of(refundTheWalletProves) })
  }

  async fill(swap: Swap): Promise<Reference | null> {
    const txid = await this.arkade.fund(await this.contracts.contract(swap.id))
    return txid === null ? null : Reference.of(txid)
  }

  // Call it only after `read` answered `funded` for a leg already `refunding`: that read looked for a claim.
  async refund(swap: Swap): Promise<Reference | null> {
    const ours = this.recordedOutpoint(swap)
    if (ours === null) throw new RuleViolated(`swap ${swap.id}: no funded outpoint recorded to refund`)
    const contract = await this.contracts.contract(swap.id)
    // A refund of dust alone would return a transaction id that nothing could tell from a refund of the fill.
    const outputs = await this.arkade.spendable(contract)
    if (!outputs.some(same(ours))) return null
    return Reference.of(await this.arkade.refund(contract, outputs))
  }

  private hasOutpointOnRecord(swap: Swap): boolean {
    return OUTPOINT.test(swap.to.fact(FactKind.Funding) ?? '')
  }

  private recordedOutpoint(swap: Swap): Outpoint | null {
    const recorded = outpointOf(swap.to.fact(FactKind.Funding))
    const mustBeRecorded = swap.to.state !== LegState.Pending && swap.to.state !== LegState.Locking
    if (recorded === null && mustBeRecorded) {
      throw new RuleViolated(`swap ${swap.id}: to leg is ${swap.to.state} with no funded outpoint recorded`)
    }
    return recorded
  }

  private thatOpensOrThrow(swap: Swap, revealed: Uint8Array | null): Preimage | null {
    if (revealed === null) return null
    const opens = revealed.length === 32 && Preimage.opens(Preimage.of(hex.encode(revealed)), swap.hashlock)
    if (!opens) throw new RuleViolated(`swap ${swap.id}: a claim revealed a preimage that does not open the hashlock`)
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
