import { hex } from '@scure/base'
import type { ValueOf } from '../../domain/shared/brand.js'
import { RuleViolated } from '../../domain/shared/error.js'
import { UnixSeconds } from '../../domain/shared/time.js'
import { Preimage } from '../../domain/swap/hashlock.js'
import { FactKind, LegState, Reference, Shown, type Observation } from '../../domain/swap/leg.js'
import type { Swap } from '../../domain/swap/swap.js'
import type {
  ArkadeLockups,
  LockupContract,
  LockupContracts,
  LockupOutpoint,
  FundedOutput,
  Outpoint,
} from '../../ports/arkade.js'
import type { ToLeg } from './leg.js'

/** How long a lockup may read as gone before that is believed: its claim is readable a little after the spend. */
export const EMPTY_LOCKUP_GRACE = 120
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
  readonly refundOpensAt: UnixSeconds
  readonly secondsToRefundAlone: number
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

// The lockup address is public from the quote on, so anyone can pay dust to it. Only an output of exactly the
// payout is ours. A spent one is still ours: a claimed fill must be found, not sent again.
const adoptFunding = (history: readonly LockupOutpoint[], payoutSats: number): LockupOutpoint | null => {
  const exact = history.filter((output) => output.value === payoutSats)
  return exact.find((output) => !output.spent) ?? exact[0] ?? null
}

export class ToArkade implements ToLeg {
  constructor(
    private readonly contracts: LockupContracts,
    private readonly arkade: ArkadeLockups,
    private readonly settings: { readonly acceptsNoRefundAlone: boolean } = { acceptsNoRefundAlone: false },
  ) {}

  async observe(swap: Swap, now: UnixSeconds): Promise<Observation> {
    const { from, to } = swap
    const fillOnRecord = to.state !== LegState.Pending && to.state !== LegState.Locking
    if (fillOnRecord && !this.hasOutpointOnRecord(swap)) {
      const state = to.state === LegState.Refunding ? 'refunding' : 'funded'
      return { state: Shown.Unusable, reason: `${state} state with no funded outpoint recorded` }
    }
    const lockup = await this.read(swap)
    if (lockup.outpoint === null) {
      const { refundOpensAt, secondsToRefundAlone } = await this.refundTimes(swap)
      const refundAloneAfter = this.settings.acceptsNoRefundAlone ? undefined : secondsToRefundAlone
      return { state: Shown.Pending, expiresAt: refundOpensAt, refundAloneAfter }
    }
    // A fill found before it was recorded is taken on first. What became of it is read on the next pass.
    if (!fillOnRecord) return { state: Shown.Locked, reference: lockup.outpoint }
    if (lockup.preimage !== null) return { state: Shown.Claimed, preimage: lockup.preimage }
    // A refund is believed only once we started one.
    if (
      to.state !== LegState.Refunding ||
      lockup.status === LockupStatus.Funded ||
      lockup.status === LockupStatus.Unrolled
    ) {
      return { state: Shown.Locked, expiresAt: await this.refundOpensFor(swap, now) }
    }
    if (lockup.status === LockupStatus.Refunded) return { state: Shown.Refunded, reference: lockup.refundTx! }
    // Giving up stops the read that could still recover the swap, so it waits while the hold can still be settled.
    const holdStillOpen = from.expiresAt !== null && now < from.expiresAt
    return now - to.since < EMPTY_LOCKUP_GRACE || holdStillOpen
      ? { state: Shown.Unknown }
      : { state: Shown.Unusable, reason: RECEIVE_LOCKUP_GONE }
  }

  // The contract may count blocks, so the time is an estimate: whether the refund is open is asked of the server.
  private async refundOpensFor(swap: Swap, now: UnixSeconds): Promise<UnixSeconds> {
    const { refundOpen, refundOpensAt } = await this.refundTimes(swap)
    return UnixSeconds.of(refundOpen ? Math.min(refundOpensAt, now) : Math.max(refundOpensAt, now + 1))
  }

  private async refundTimes(swap: Swap): Promise<RefundTimes> {
    const contract = await this.contracts.contract(swap.id)
    return {
      refundOpen: await this.arkade.refundOpen(contract),
      refundOpensAt: UnixSeconds.of(await this.arkade.refundOpensAt(contract)),
      secondsToRefundAlone: this.arkade.secondsToRefundAlone(contract),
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
      // When that cannot be learned, the refund is taken as open: the full read below is the careful one.
      const refundOpen = await arkade.refundOpen(contract).catch(() => true)
      if (spendable.some(same(recorded)) && !refundOpen) return lockupAt(LockupStatus.Funded, recorded)
    }

    const history = await arkade.history(contract)
    const ours =
      recorded ?? history.find((output) => output.txid === fundTxid) ?? adoptFunding(history, contract.payoutSats)
    if (ours === null) return { status: LockupStatus.NotFunded, outpoint: null, preimage: null, refundTx: null }
    const seen = history.find(same(ours)) ?? null
    if (recorded === null && seen?.spent === false) return lockupAt(LockupStatus.Funded, ours)

    // A claim counts on any output the script held: a fill sent twice has siblings, and each reveals the preimage.
    // Our own output is always searched, so indexer lag never narrows the search.
    const searched = seen === null ? [...history, ours] : history
    const preimage = this.verified(swap, await arkade.claimPreimage(contract, searched))
    if (preimage !== null) return lockupAt(LockupStatus.Claimed, ours, { preimage })

    // Before the spendable read, which shows an unrolled lockup as empty. Where it cannot be refunded on
    // Bitcoin there is nothing to do about it, and it is judged like any other output.
    const unrolled = history.some((output) => same(ours)(output) && output.unrolled === true)
    if (unrolled && arkade.canRefundUnrolled) return lockupAt(LockupStatus.Unrolled, ours)
    // The history is final about a spent output. About an unspent one only the spendable read is:
    // an output in an expired batch is neither spent nor spendable.
    if (seen?.spent !== true) {
      const now = spendable ?? (await arkade.spendable(contract))
      if (now.some(same(ours))) return lockupAt(LockupStatus.Funded, ours)
      if (seen !== null) return lockupAt(LockupStatus.Gone, ours)
    }

    // A refund id on record is not proof, even with our output spent: a refund made by hand may have swept only
    // dust while the client's claim took ours and is not readable yet. Only the wallet can prove a refund, by
    // rebuilding the spend of what was spent through the refund leaf.
    const lost =
      swap.to.state === LegState.Refunding ? ((await arkade.finalizePendingRefund?.(contract)) ?? null) : null
    return lost === null
      ? lockupAt(LockupStatus.Gone, ours)
      : lockupAt(LockupStatus.Refunded, ours, { refundTx: Reference.of(lost) })
  }

  /** Null only when it is certain nothing left our wallet. A throw does not mean it was not filled: read it again. */
  async fill(swap: Swap): Promise<Reference | null> {
    const txid = await this.arkade.fund(await this.contracts.contract(swap.id))
    return txid === null ? null : Reference.of(txid)
  }

  // Call it only after `read` answered `funded` for a leg already `refunding`: that read looked for a claim.
  // Null when our own output is not there. A throw does not mean it was not refunded: read it again.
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

  // A claim that reveals something other than this swap's preimage contradicts the contract: nothing may act on it.
  private verified(swap: Swap, revealed: Uint8Array | null): Preimage | null {
    if (revealed === null) return null
    const opens =
      swap.hashlock !== null &&
      revealed.length === 32 &&
      Preimage.opens(Preimage.of(hex.encode(revealed)), swap.hashlock)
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
