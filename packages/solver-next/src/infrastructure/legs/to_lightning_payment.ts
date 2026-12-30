import type { ValueOf } from '../../domain/shared/brand.js'
import { Reason, ReasonCode } from '../../domain/shared/reason.js'
import {
  AnsweringNodeUnread,
  DepositEndsTooSoon,
  DepositWithoutDeadline,
  FailureOnOtherNode,
  FailureOnUnreadNode,
  PreimageMismatch,
} from '../../domain/shared/error.js'
import type { Timestamp } from '../../domain/shared/time.js'
import { Preimage } from '../../domain/swap/hashlock.js'
import { FactKind, LegState, Reference, ObservedState, Observation, type FillTerms } from '../../domain/swap/leg.js'
import { MAX_ORPHANED_REGISTRATION, MIN_INVOICE_LIFE, blocksToDuration } from '../../domain/contract/timing.js'
import { LightningPayment, feeLimitSats, isWithinLookupGrace } from '../../domain/contract/lightning_payment.js'
import type { Swap } from '../../domain/swap/swap.js'
import {
  HoldStatus,
  PaymentResultStatus,
  SendHtlcStatus,
  PaymentEvidence,
  PaymentHashRegistered,
  PaymentNotStarted,
  type PayingNode,
  type InvoicesToPay,
} from '../../ports/lightning.js'
import { Fill, Transfer, type ToLeg } from '../../ports/leg.js'

export const PaymentStatus = {
  /** Certain: the node holds nothing against the hash. */
  NotSent: 'not_sent',
  InFlight: 'in_flight',
  Paid: 'paid',
  /** Over, and nothing was delivered. */
  Failed: 'failed',
  /** No payment id is on record and the node cannot be asked by hash. */
  Unknown: 'unknown',
} as const

export type PaymentStatus = ValueOf<typeof PaymentStatus>

export interface PaymentSeen {
  readonly status: PaymentStatus
  /** A paid payment can be without one for a while. Nothing can be collected until it is here. */
  readonly preimage: Preimage | null
  readonly feePaidSats: number | null
  /** The node says it failed because it never heard of it. Right after sending, wait before believing that. */
  readonly hasNoRecord: boolean
}

const seenAs = (status: PaymentStatus, known: Partial<PaymentSeen> = {}): PaymentSeen => ({
  status,
  preimage: null,
  feePaidSats: null,
  hasNoRecord: false,
  ...known,
})

// The key production already sends, so a payment started by today's code is not paid again.
export const idempotencyKeyOf = (swap: Swap): string => `swap-${swap.hashlock}`

// A node that answers with a wrong preimage is not asked again: a person looks at the payment.
const unusableOnMismatch = (error: unknown): Observation => {
  if (error instanceof PreimageMismatch) {
    return Observation.unusable(Reason.of(ReasonCode.WrongPreimage))
  }
  throw error
}

const parsePreimage = (revealed: string): Preimage | null => {
  try {
    return Preimage.of(revealed.toLowerCase())
  } catch {
    return null
  }
}

interface NodeIdentity {
  readonly backend: string | null
  readonly wallet: string | null
}

const isKnownToDiffer = (one: string | null, other: string | null): boolean => Boolean(one && other && one !== other)

const nameOf = ({ backend, wallet }: NodeIdentity): string => `${backend ?? '?'}/${wallet ?? '?'}`

interface OtherNode {
  readonly startedOn: string
  readonly answeringOn: string
}

/** The `to` leg of a Lightning send: our node pays the client's invoice and learns the preimage. */
export class ToLightningPayment implements ToLeg {
  constructor(
    private readonly node: PayingNode,
    private readonly invoices: InvoicesToPay,
    private readonly backendName?: string,
  ) {}

  async observe(swap: Swap, now: Timestamp): Promise<Observation> {
    if (swap.isFilling) {
      return this.observeSent(swap, now).catch(unusableOnMismatch)
    }
    if (swap.hasFillStarted) {
      return Observation.unknown()
    }
    return this.observeUnsent(swap, now)
  }

  private async observeUnsent(swap: Swap, now: Timestamp): Promise<Observation> {
    const { validUntil } = swap.quote
    const isExpiringSoon =
      validUntil !== null && validUntil.isAfter(now) && now.until(validUntil).isShorterThan(MIN_INVOICE_LIFE)
    if (isExpiringSoon) {
      return Observation.unusable(Reason.of(ReasonCode.InvoiceExpiresTooSoon))
    }
    if (await this.isOurOwnInvoice(swap)) {
      return Observation.unusable(Reason.of(ReasonCode.OwnInvoice))
    }
    return Observation.pending(await this.fillTerms(swap, now))
  }

  // Paying it would make two swaps of one hash. A node that cannot say is taken as it is today: the invoice is paid.
  private async isOurOwnInvoice(swap: Swap): Promise<boolean> {
    try {
      return (await this.node.getOwnInvoiceState(swap.hashlock)) !== null
    } catch {
      return false
    }
  }

  private async fillTerms(swap: Swap, now: Timestamp): Promise<FillTerms> {
    const { blocks } = await this.invoices.of(swap)
    const payment = LightningPayment.of(blocks)
    return {
      refundOpensAt: now.plus(blocksToDuration(payment.minCltvDelta() + 1)),
      unilateralRefundAfter: blocks.enforcesRouteCltv ? null : blocksToDuration(payment.maxCltvDelta()),
    }
  }

  private async observeSent(swap: Swap, now: Timestamp): Promise<Observation> {
    const hasNoPaymentId = swap.to.fact(FactKind.Funding) === null
    const node = hasNoPaymentId ? await this.answeringNode(swap) : null
    if (node?.other) {
      return Observation.unusable(Reason.paymentOnAnotherNode(node.other))
    }

    const { status, preimage, hasNoRecord } = await this.read(swap)
    if (status === PaymentStatus.Paid && preimage !== null) {
      return Observation.claimed({ preimage })
    }
    if (node?.isUnconfirmed) {
      throw new AnsweringNodeUnread(swap.id)
    }
    // By its id a paid payment may lack the preimage for a while. By the hash alone it never comes: the money is gone.
    if (hasNoPaymentId && status === PaymentStatus.Paid) {
      return Observation.unusable(Reason.of(ReasonCode.SettledWithoutPreimage))
    }

    const isWithinGrace = isWithinLookupGrace(swap.to.since, now)
    if (status === PaymentStatus.NotSent && isWithinGrace) {
      // Never waited on: a row without its key was not written by a send of ours, so no answer is on its way.
      const { idempotencyKey } = await this.invoices.of(swap)
      return idempotencyKey === null
        ? Observation.unusable(Reason.of(ReasonCode.NoIdempotencyKey))
        : Observation.unknown()
    }

    if (status === PaymentStatus.NotSent) {
      const { idempotencyKey } = await this.invoices.of(swap)
      if (idempotencyKey === null) {
        return Observation.unusable(Reason.of(ReasonCode.NoIdempotencyKey))
      }
      // Sent again from where it stands: an invoice about to lapse is the node's to turn down.
      return Observation.pendingNotSentResendable(await this.fillTerms(swap, now))
    }

    if (status !== PaymentStatus.Failed || (hasNoRecord && isWithinGrace)) {
      return Observation.unknown()
    }

    // Thrown, not halted: a node that was the wrong one for a minute must not strand a payment in flight.
    const { other, isUnconfirmed } = await this.answeringNode(swap)
    if (other !== null) {
      throw new FailureOnOtherNode(swap.id, other.startedOn, other.answeringOn)
    }
    if (isUnconfirmed) {
      throw new FailureOnUnreadNode(swap.id)
    }
    return this.observeFailed(swap)
  }

  // The invoice may be our own: then the payer is another client of ours, and our node could still collect on
  // this hash after the payment to it failed. Nothing is certain until our node says the invoice was never paid.
  private async observeFailed(swap: Swap): Promise<Observation> {
    const notAsked = Observation.unusable(Reason.of(ReasonCode.OwnInvoiceNotAsked))
    let own
    try {
      own = await this.node.getOwnInvoiceState(swap.hashlock)
    } catch {
      return notAsked
    }
    if (own !== null) {
      const isUnpaid = own.status === HoldStatus.Pending || own.status === HoldStatus.Cancelled
      return isUnpaid
        ? Observation.unusableNotSent(Reason.of(ReasonCode.OwnInvoiceUnpaid))
        : Observation.unusable(Reason.of(ReasonCode.OwnInvoiceMayCollect))
    }
    // A failure learned by the hash is handled like one learned by polling the payment id.
    return Observation.unusableNotSent(Reason.of(ReasonCode.PaymentFailed))
  }

  // A payment committed on another node is invisible to this one, so asking by the hash proves nothing and
  // sending again would pay twice. A side that kept nothing cannot be compared and does not count as different.
  private async answeringNode(swap: Swap): Promise<{ other: OtherNode | null; isUnconfirmed: boolean }> {
    const { startedOn } = await this.invoices.of(swap)
    const wallet = await this.node.walletFingerprint().catch(() => undefined)
    const started: NodeIdentity = { backend: startedOn?.backend ?? null, wallet: startedOn?.wallet ?? null }
    const answering: NodeIdentity = { backend: this.backendName ?? null, wallet: wallet ?? null }
    const isDifferent =
      isKnownToDiffer(started.backend, answering.backend) || isKnownToDiffer(started.wallet, answering.wallet)
    const other = isDifferent ? { startedOn: nameOf(started), answeringOn: nameOf(answering) } : null
    return { other, isUnconfirmed: Boolean(started.wallet && !answering.wallet) }
  }

  async read(swap: Swap): Promise<PaymentSeen> {
    const hash = swap.hashlock
    const id = swap.to.fact(FactKind.Funding)
    if (id !== null) {
      const payment = await this.node.getPayment(id)
      switch (payment.status) {
        case PaymentResultStatus.Succeeded:
          return seenAs(PaymentStatus.Paid, {
            preimage: this.verifiedPreimage(swap, payment.preimage),
            feePaidSats: payment.feePaidSats ?? null,
          })
        case PaymentResultStatus.Pending:
          return seenAs(PaymentStatus.InFlight)
        case PaymentResultStatus.Failed:
          return seenAs(PaymentStatus.Failed, { hasNoRecord: payment.evidence === PaymentEvidence.NoRecord })
        default:
          return seenAs(PaymentStatus.Unknown)
      }
    }

    // A crash between paying and recording the id leaves only the hash to ask by.
    const htlc = await this.node.getSendHtlcState(hash)
    switch (htlc?.status) {
      case undefined:
        return seenAs(PaymentStatus.NotSent)
      case SendHtlcStatus.Committed:
        return seenAs(PaymentStatus.InFlight)
      case SendHtlcStatus.Settled:
        return seenAs(PaymentStatus.Paid, { preimage: this.verifiedPreimage(swap, htlc.preimage) })
      case SendHtlcStatus.Returned:
        return seenAs(PaymentStatus.Failed)
      default:
        return seenAs(PaymentStatus.Unknown)
    }
  }

  // The id on record names one attempt; the hash answers for every attempt, also one no row kept.
  async hasUnrecordedFill(swap: Swap): Promise<boolean> {
    const htlc = await this.node.getSendHtlcState(swap.hashlock)
    return htlc !== null && htlc.status !== SendHtlcStatus.Returned
  }

  async fill(swap: Swap, now: Timestamp): Promise<Fill> {
    const deadline = swap.from.refundOpensAt
    if (deadline === null) {
      throw new DepositWithoutDeadline(swap.id)
    }
    const { invoice, blocks, quotedRoutingFeeSats } = await this.invoices.of(swap)
    const payment = LightningPayment.of(blocks)
    const maxCltvBlocks = payment.cltvLimit(deadline, now)
    const minRoute = payment.minCltvDelta()
    // `nextStep` refuses such a fill in the same pass. Checked again here, so no caller can send an order no route fits.
    const hasNoRoute = maxCltvBlocks <= minRoute
    if (hasNoRoute) {
      throw new DepositEndsTooSoon(swap.id)
    }
    const order = {
      invoice,
      maxFeeSats: quotedRoutingFeeSats ?? feeLimitSats(Number(swap.to.amount.units)),
      maxCltvBlocks,
      idempotencyKey: idempotencyKeyOf(swap),
    }
    try {
      return Fill.sent(Reference.of((await this.node.payInvoice(order)).id))
    } catch (error) {
      if (error instanceof PaymentNotStarted) {
        return Fill.notSent(`swap ${swap.id}: ${error.message}`)
      }
      // Counted from the start of the fill, which is on record, so a restart does not start the count again.
      const isRefusingTheHash = error instanceof PaymentHashRegistered
      if (isRefusingTheHash && now.since(swap.to.since).isAtLeast(MAX_ORPHANED_REGISTRATION)) {
        return Fill.blocked(Reason.orphanedRegistration(error.message))
      }
      throw error
    }
  }

  /** A failed Lightning payment returns to us without a refund transaction. */
  async refund(): Promise<Transfer> {
    return Transfer.notSent('a failed payment returns by itself')
  }

  private verifiedPreimage(swap: Swap, revealed: string | undefined): Preimage | null {
    if (!revealed) {
      return null
    }
    const preimage = parsePreimage(revealed)
    if (preimage === null || !Preimage.opens(preimage, swap.hashlock)) {
      throw new PreimageMismatch(swap.id)
    }
    return preimage
  }
}
