import type { ValueOf } from '../../domain/shared/brand.js'
import { RuleViolated } from '../../domain/shared/error.js'
import type { Timestamp } from '../../domain/shared/time.js'
import { Preimage } from '../../domain/swap/hashlock.js'
import { FactKind, LegState, Reference, ObservedState, type Observation } from '../../domain/swap/leg.js'
import { MIN_INVOICE_LIFE, blocksToDuration } from '../../domain/contract/timing.js'
import {
  maxPaymentBlocks,
  routingFeeCapSats,
  minRouteBlocks,
  isWithinLookupGrace,
} from '../../domain/contract/lightning_payment.js'
import type { Swap } from '../../domain/swap/swap.js'
import {
  HoldStatus,
  PaymentResultStatus,
  SendHtlcStatus,
  PaymentEvidence,
  type PayingNode,
  type PaymentResult,
  type InvoicesToPay,
} from '../../ports/lightning.js'
import type { ToLeg } from '../../ports/leg.js'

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

export interface Payment {
  readonly status: PaymentStatus
  /** A paid payment can be without one for a while. Nothing can be collected until it is here. */
  readonly preimage: Preimage | null
  readonly feePaidSats: number | null
  /** The node says it failed because it never heard of it. Right after sending, wait before believing that. */
  readonly hasNoRecord: boolean
}

const payment = (status: PaymentStatus, known: Partial<Payment> = {}): Payment => ({
  status,
  preimage: null,
  feePaidSats: null,
  hasNoRecord: false,
  ...known,
})

const parsePreimage = (revealed: string): Preimage | null => {
  try {
    return Preimage.of(revealed.toLowerCase())
  } catch {
    return null
  }
}

/** The `to` leg of a Lightning send: our node pays the client's invoice and learns the preimage. */
export class ToLightning implements ToLeg {
  constructor(
    private readonly node: PayingNode,
    private readonly invoices: InvoicesToPay,
    private readonly backendName?: string,
  ) {}

  async observe(swap: Swap, now: Timestamp): Promise<Observation> {
    if (swap.to.state === LegState.Locking) return this.observeSent(swap, now)
    if (swap.to.state !== LegState.Pending) return { state: ObservedState.Unknown }
    return this.observeUnsent(swap, now)
  }

  private async observeUnsent(swap: Swap, now: Timestamp): Promise<Observation> {
    const { validUntil } = swap.quote
    const isExpiringSoon =
      validUntil !== null && validUntil.isAfter(now) && now.until(validUntil).isShorterThan(MIN_INVOICE_LIFE)
    if (isExpiringSoon) {
      return { state: ObservedState.Unusable, reason: 'refused to pay: invoice_expires_too_soon' }
    }
    const { blocks } = await this.invoices.of(swap)
    const { routeBudget, isRouteCapped } = blocks
    const minHtlcBlocks = minRouteBlocks(blocks) + 1
    const maxHtlcBlocks = minRouteBlocks(blocks) + routeBudget
    return {
      state: ObservedState.Pending,
      refundOpensAt: now.plus(blocksToDuration(minHtlcBlocks)),
      unilateralRefundAfter: isRouteCapped ? undefined : blocksToDuration(maxHtlcBlocks),
    }
  }

  private async observeSent(swap: Swap, now: Timestamp): Promise<Observation> {
    const hasNoPaymentId = swap.to.fact(FactKind.Funding) === null
    const node = hasNoPaymentId ? await this.answeringNode(swap) : null
    if (node?.other)
      return { state: ObservedState.Unusable, reason: `refused to re-submit: ${node.other} — reconcile before retry` }
    const { status, preimage, hasNoRecord } = await this.read(swap)
    if (status === PaymentStatus.Paid && preimage !== null) return { state: ObservedState.Claimed, preimage }
    if (node?.isUnconfirmed) {
      throw new RuleViolated(`swap ${swap.id}: not re-submitting: cannot read which Lightning node is answering`)
    }
    const isWithinGrace = isWithinLookupGrace(swap.to.since, now)
    if (status === PaymentStatus.NotSent)
      return isWithinGrace ? { state: ObservedState.Unknown } : { state: ObservedState.Pending, wasNotSent: true }
    // Sent again: the idempotency key makes that the same payment.
    const isUnqueryable = hasNoPaymentId && !this.node.getSendHtlcState
    if (isUnqueryable) {
      const again = await this.observeUnsent(swap, now)
      return again.state === ObservedState.Pending ? { ...again, canResend: true } : again
    }
    if (status !== PaymentStatus.Failed) return { state: ObservedState.Unknown }
    if (hasNoRecord && isWithinGrace) return { state: ObservedState.Unknown }
    return this.observeFailed(swap)
  }

  // The invoice may be our own: then the payer is another client of ours, and our node could still collect on
  // this hash after the payment to it failed. Nothing is certain until our node says the invoice was never paid.
  private async observeFailed(swap: Swap): Promise<Observation> {
    const unusable = (reason: string): Observation => ({ state: ObservedState.Unusable, reason })
    const notSent = (reason: string): Observation => ({ state: ObservedState.Unusable, reason, wasNotSent: true })
    const notAsked = unusable('lightning payment failed terminally; the self-payment probe could not be asked')
    let own
    try {
      if (!this.node.getOwnInvoiceState) return notAsked
      own = await this.node.getOwnInvoiceState(swap.hashlock)
    } catch {
      return notAsked
    }
    if (own !== null) {
      const unpaid = own.status === HoldStatus.Pending || own.status === HoldStatus.Cancelled
      return unpaid
        ? notSent('self-payment failed terminally; our own node says it was never paid')
        : unusable(
            'lightning payment failed terminally; refund withheld — our own node may still collect against this hash',
          )
    }
    // The node's word is the same however it was asked, so a failure learned by the hash ends as a polled one does.
    return notSent('lightning payment failed terminally')
  }

  // A payment committed on another node is invisible to this one, so asking by the hash proves nothing and
  // sending again would pay twice. A side that kept nothing cannot be compared and does not count as different.
  private async answeringNode(swap: Swap): Promise<{ other: string | null; isUnconfirmed: boolean }> {
    const { startedOn } = await this.invoices.of(swap)
    const wallet = await this.node.walletFingerprint?.().catch(() => undefined)
    const { backend = null, wallet: startedWallet = null } = startedOn ?? {}
    const isDifferent =
      Boolean(backend && this.backendName && backend !== this.backendName) ||
      Boolean(startedWallet && wallet && startedWallet !== wallet)
    const other = isDifferent
      ? `payment attempted on ${backend ?? '?'}/${startedWallet ?? '?'}, ` +
        `now on ${this.backendName ?? '?'}/${wallet ?? '?'}; a payment there is invisible here`
      : null
    return { other, isUnconfirmed: Boolean(startedWallet && !wallet) }
  }

  async read(swap: Swap): Promise<Payment> {
    const hash = swap.hashlock
    const id = swap.to.fact(FactKind.Funding)
    if (id !== null) return this.toPayment(swap, await this.node.getPayment(id))
    // A crash between paying and recording the id leaves only the hash to ask by.
    if (!this.node.getSendHtlcState) return payment(PaymentStatus.Unknown)
    const htlc = await this.node.getSendHtlcState(hash)
    switch (htlc?.status) {
      case undefined:
        return payment(PaymentStatus.NotSent)
      case SendHtlcStatus.Committed:
        return payment(PaymentStatus.InFlight)
      case SendHtlcStatus.Settled:
        return payment(PaymentStatus.Paid, { preimage: this.verifiedPreimage(swap, htlc.preimage) })
      case SendHtlcStatus.Returned:
        return payment(PaymentStatus.Failed)
      default:
        return payment(PaymentStatus.Unknown)
    }
  }

  async fill(swap: Swap, now: Timestamp): Promise<Reference> {
    const deadline = swap.from.refundOpensAt
    if (deadline === null) throw new RuleViolated(`swap ${swap.id}: the deposit has no deadline to pay within`)
    const { invoice, blocks, quotedRoutingFeeSats } = await this.invoices.of(swap)
    const maxCltvBlocks = maxPaymentBlocks(blocks, deadline, now)
    const minRoute = minRouteBlocks(blocks)
    // `nextStep` refuses such a fill in the same pass. Checked again here, so no caller can send an order no route fits.
    const hasNoRoute = maxCltvBlocks <= minRoute
    if (hasNoRoute) {
      throw new RuleViolated(`swap ${swap.id}: the deposit ends too soon for the payment's HTLC`)
    }
    const sent = await this.node.payInvoice({
      invoice,
      maxFeeSats: quotedRoutingFeeSats ?? routingFeeCapSats(Number(swap.to.amount.units)),
      maxCltvBlocks,
      // The key production already sends, so a payment started by today's code is not paid again.
      idempotencyKey: `swap-${swap.hashlock}`,
    })
    return Reference.of(sent.id)
  }

  /** A payment that fails comes back by itself: there is nothing to take back. */
  async refund(): Promise<null> {
    return null
  }

  private toPayment(swap: Swap, seen: PaymentResult): Payment {
    switch (seen.status) {
      case PaymentResultStatus.Succeeded:
        return payment(PaymentStatus.Paid, {
          preimage: this.verifiedPreimage(swap, seen.preimage),
          feePaidSats: seen.feePaidSats ?? null,
        })
      case PaymentResultStatus.Pending:
        return payment(PaymentStatus.InFlight)
      case PaymentResultStatus.Failed:
        return payment(PaymentStatus.Failed, { hasNoRecord: seen.evidence === PaymentEvidence.NoRecord })
      default:
        return payment(PaymentStatus.Unknown)
    }
  }

  private verifiedPreimage(swap: Swap, revealed: string | undefined): Preimage | null {
    if (!revealed) return null
    const preimage = parsePreimage(revealed)
    if (preimage === null || !Preimage.opens(preimage, swap.hashlock)) {
      throw new RuleViolated(`swap ${swap.id}: the node reported a preimage that does not open the hashlock`)
    }
    return preimage
  }
}
