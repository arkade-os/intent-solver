import type { HtlcBlocks } from '../domain/contract/lightning_payment.js'
import type { ValueOf } from '../domain/shared/brand.js'
import type { Timestamp } from '../domain/shared/time.js'
import type { Hashlock, Preimage } from '../domain/swap/hashlock.js'
import type { Reference } from '../domain/swap/leg.js'
import type { Swap } from '../domain/swap/swap.js'

export const HoldStatus = {
  Pending: 'pending',
  Armed: 'armed',
  Settled: 'settled',
  Cancelled: 'cancelled',
  Unknown: 'unknown',
} as const

export type HoldStatus = ValueOf<typeof HoldStatus>

export interface HoldState {
  readonly status: HoldStatus
  /** Null when the node gives no usable time, which it may do even while it holds a payment. */
  readonly expiresAt: Timestamp | null
}

// The method names are the ones the node adapters already have.
export interface HoldInvoiceNode {
  getHoldState(paymentHash: Hashlock): Promise<HoldState>
  settleHold(preimage: Preimage): Promise<void>
  /** Only for an invoice nobody paid. A node cannot promise to hand a held payment back. */
  cancelHold(paymentHash: Hashlock): Promise<void>
}

export const PaymentResultStatus = {
  Pending: 'pending',
  Succeeded: 'succeeded',
  Failed: 'failed',
} as const

export type PaymentResultStatus = ValueOf<typeof PaymentResultStatus>

export const PaymentEvidence = {
  /** The node never heard of the payment. Right after sending, that can be lag. */
  NoRecord: 'no_record',
  InFlight: 'in_flight',
  Terminal: 'terminal',
} as const

export type PaymentEvidence = ValueOf<typeof PaymentEvidence>

export interface PaymentResult {
  readonly id: string
  readonly status: PaymentResultStatus
  readonly evidence?: PaymentEvidence
  /** Often missing on the first answer, even for a payment that succeeds, and not checked against the hash. */
  readonly preimage?: string
  readonly feePaidSats?: number
}

export const SendHtlcStatus = {
  Committed: 'committed',
  Settled: 'settled',
  Returned: 'returned',
} as const

export type SendHtlcStatus = ValueOf<typeof SendHtlcStatus>

export interface SendHtlcState {
  readonly status: SendHtlcStatus
  /** Not checked against the hash. */
  readonly preimage?: string
}

export interface PayInvoiceParams {
  readonly invoice: string
  readonly maxFeeSats: number
  /** The same key on every call for one swap, so a repeated call cannot pay twice. */
  readonly idempotencyKey: string
  /** Blocks from now. The payment must not outlive the client's refund deadline. */
  readonly maxCltvBlocks: number
}

/** Thrown by `payInvoice` when it is certain the call sent nothing and committed nothing. */
export class PaymentNotStarted extends Error {
  constructor(reason: string) {
    super(reason)
    this.name = new.target.name
  }
}

/** Thrown by `payInvoice` when the node refuses the hash because it already holds something against it. */
export class PaymentHashRegistered extends Error {
  constructor(reason: string) {
    super(reason)
    this.name = new.target.name
  }
}

export interface PayingNode {
  payInvoice(params: PayInvoiceParams): Promise<PaymentResult>
  /** Failed only for a cause the node names as final. Any other error is a payment still on its way. */
  getPayment(id: Reference): Promise<PaymentResult>
  // A node that cannot answer one of these throws. It never answers null for "cannot say".
  /** Null when nothing is committed against the hash. */
  getSendHtlcState(paymentHash: Hashlock): Promise<SendHtlcState | null>
  walletFingerprint(): Promise<string>
  /** The invoice on this hash when this node issued it, else null. */
  getOwnInvoiceState(paymentHash: Hashlock): Promise<HoldState | null>
}

export interface InvoiceToPay {
  readonly invoice: string
  readonly blocks: HtlcBlocks
  /** The routing fee the quote was priced with. Null where the quote kept none. */
  readonly quotedRoutingFeeSats: number | null
  /** The key the payment was started under. Null before it is started, and on a row no writer left. */
  readonly idempotencyKey: string | null
  /** The node the payment was started on, as far as that was kept. */
  readonly startedOn?: { readonly backend: string | null; readonly wallet: string | null }
}

export interface InvoicesToPay {
  of(swap: Swap): Promise<InvoiceToPay>
}
