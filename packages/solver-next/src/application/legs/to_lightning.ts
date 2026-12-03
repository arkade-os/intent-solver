import type { ValueOf } from '../../domain/shared/brand.js'
import { RuleViolated } from '../../domain/shared/error.js'
import type { UnixSeconds } from '../../domain/shared/time.js'
import { Preimage, type Hashlock } from '../../domain/swap/hashlock.js'
import { Reference, type Observation } from '../../domain/swap/leg.js'
import {
  SECONDS_PER_BLOCK,
  SHORTEST_INVOICE_LIFE_LEFT,
  blocksThePaymentMayTake,
  routingFeeCapSats,
  type HtlcBlocks,
} from './lightning_send_rules.js'
import type { Swap } from '../../domain/swap/swap.js'
import { PaymentResultStatus, SendHtlcStatus, type PayingNode, type PaymentResult } from '../../ports/lightning.js'
import type { ToLeg } from './leg.js'

export const SEND_INVOICE_EXPIRES_TOO_SOON = 'refused to pay: invoice_expires_too_soon'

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
  readonly noRecord: boolean
}

export interface InvoiceToPay {
  readonly invoice: string
  readonly blocks: HtlcBlocks
  /** The routing fee the quote was priced with. Null where the quote kept none. */
  readonly quotedRoutingFeeSats: number | null
}

const payment = (status: PaymentStatus, known: Partial<Payment> = {}): Payment => ({
  status,
  preimage: null,
  feePaidSats: null,
  noRecord: false,
  ...known,
})

const hashOf = (swap: Swap): Hashlock => {
  if (swap.hashlock === null) throw new RuleViolated(`swap ${swap.id}: a Lightning payment needs a hashlock`)
  return swap.hashlock
}

const wellFormed = (revealed: string): Preimage | null => {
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
    private readonly invoices: { of(swap: Swap): Promise<InvoiceToPay> },
  ) {}

  async observe(swap: Swap, now: UnixSeconds): Promise<Observation> {
    if (swap.to.state === 'locking') return this.sent(swap)
    if (swap.to.state !== 'pending') return { state: 'unknown' }
    const { validUntil } = swap.quote
    const lifeLeft = validUntil === null ? Infinity : validUntil - now
    if (lifeLeft > 0 && lifeLeft < SHORTEST_INVOICE_LIFE_LEFT) {
      return { state: 'unusable', reason: SEND_INVOICE_EXPIRES_TOO_SOON }
    }
    // The shortest HTLC the invoice can be paid with, and the longest one a node that cannot cap the route may get.
    const { blocks } = await this.invoices.of(swap)
    const { finalHop, bestRouteHint, worstRouteHint, routeBudget, nodeCapsTheRoute } = blocks
    const hint = nodeCapsTheRoute ? bestRouteHint : worstRouteHint
    return {
      state: 'pending',
      expiresAt: (now + (finalHop + hint + 1) * SECONDS_PER_BLOCK) as UnixSeconds,
      refundAloneAfter: nodeCapsTheRoute ? undefined : (finalHop + hint + routeBudget) * SECONDS_PER_BLOCK,
    }
  }

  // A payment that failed, or that the node does not know, is not judged here yet.
  private async sent(swap: Swap): Promise<Observation> {
    const { status, preimage } = await this.read(swap)
    return status === PaymentStatus.Paid && preimage !== null ? { state: 'claimed', preimage } : { state: 'unknown' }
  }

  async read(swap: Swap): Promise<Payment> {
    const hash = hashOf(swap)
    const id = swap.to.fact('funding')
    if (id !== null) return this.judged(swap, await this.node.getPayment(id))
    // A crash between paying and recording the id leaves only the hash to ask by.
    if (!this.node.getSendHtlcState) return payment(PaymentStatus.Unknown)
    const htlc = await this.node.getSendHtlcState(hash)
    switch (htlc?.status) {
      case undefined:
        return payment(PaymentStatus.NotSent)
      case SendHtlcStatus.Committed:
        return payment(PaymentStatus.InFlight)
      case SendHtlcStatus.Settled:
        return payment(PaymentStatus.Paid, { preimage: this.verified(swap, htlc.preimage) })
      case SendHtlcStatus.Returned:
        return payment(PaymentStatus.Failed)
      default:
        return payment(PaymentStatus.Unknown)
    }
  }

  /** A throw does not mean nothing was sent: observe again. The HTLC is capped to end before the deposit does. */
  async fill(swap: Swap, now: UnixSeconds): Promise<Reference> {
    const deadline = swap.from.expiresAt
    if (deadline === null) throw new RuleViolated(`swap ${swap.id}: the deposit has no deadline to pay within`)
    const { invoice, blocks, quotedRoutingFeeSats } = await this.invoices.of(swap)
    const maxCltvBlocks = blocksThePaymentMayTake(blocks, deadline, now)
    const shortestRoute = blocks.finalHop + (blocks.nodeCapsTheRoute ? blocks.bestRouteHint : blocks.worstRouteHint)
    // `next` refuses such a fill in the same pass. Checked again here, so no caller can send an order no route fits.
    if (maxCltvBlocks <= shortestRoute) {
      throw new RuleViolated(`swap ${swap.id}: the deposit ends too soon for the payment's HTLC`)
    }
    const sent = await this.node.payInvoice({
      invoice,
      maxFeeSats: quotedRoutingFeeSats ?? routingFeeCapSats(Number(swap.to.amount.units)),
      maxCltvBlocks,
      // The key production already sends, so a payment started by today's code is not paid again.
      idempotencyKey: `swap-${hashOf(swap)}`,
    })
    return Reference.of(sent.id)
  }

  /** A payment that fails comes back by itself: there is nothing to take back. */
  async refund(): Promise<null> {
    return null
  }

  private judged(swap: Swap, seen: PaymentResult): Payment {
    switch (seen.status) {
      case PaymentResultStatus.Succeeded:
        return payment(PaymentStatus.Paid, {
          preimage: this.verified(swap, seen.preimage),
          feePaidSats: seen.feePaidSats ?? null,
        })
      case PaymentResultStatus.Pending:
        return payment(PaymentStatus.InFlight)
      case PaymentResultStatus.Failed:
        return payment(PaymentStatus.Failed, { noRecord: seen.evidence === 'no_record' })
      default:
        return payment(PaymentStatus.Unknown)
    }
  }

  // A preimage that does not open this swap's hashlock collects nothing: nothing may act on it.
  private verified(swap: Swap, revealed: string | undefined): Preimage | null {
    if (!revealed) return null
    const preimage = wellFormed(revealed)
    if (preimage === null || !Preimage.opens(preimage, hashOf(swap))) {
      throw new RuleViolated(`swap ${swap.id}: the node reported a preimage that does not open the hashlock`)
    }
    return preimage
  }
}
